/* Pure synchronization helpers shared by the browser app and Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EstudoSyncCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_SRS_PRESETS = ['default', 'intensive', 'longterm'];

  function stableStudentValue(value) {
    if (Array.isArray(value)) {
      return '[' + value.map((item) => (
        item === undefined || typeof item === 'function' || typeof item === 'symbol'
          ? 'null'
          : stableStudentValue(item)
      )).join(',') + ']';
    }
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort()
        .filter((key) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
        .map((key) => JSON.stringify(key) + ':' + stableStudentValue(value[key]))
        .join(',') + '}';
    }
    return JSON.stringify(value);
  }

  function mergeStudentRecords(localItems, cloudItems, keyName, label) {
    const merged = new Map();
    const conflicts = [];
    const addItem = (item, index, source) => {
      const key = item && item[keyName] != null
        ? String(item[keyName])
        : source + '-' + index + '-' + stableStudentValue(item);
      if (!merged.has(key)) {
        merged.set(key, item);
        return;
      }
      // IDs duplicados e divergentes no próprio snapshot também são ambíguos:
      // preservar o primeiro valor e bloquear a mesclagem é mais seguro que sobrescrever.
      if (stableStudentValue(merged.get(key)) !== stableStudentValue(item)) conflicts.push(label);
    };
    (Array.isArray(cloudItems) ? cloudItems : []).forEach((item, index) => addItem(item, index, 'cloud'));
    (Array.isArray(localItems) ? localItems : []).forEach((item, index) => addItem(item, index, 'local'));
    return { value: Array.from(merged.values()), conflicts };
  }

  function mergeStudentMap(localMap, cloudMap, label, latestReview = false) {
    const merged = {};
    const conflicts = [];
    const hasOwn = (target, key) => Object.prototype.hasOwnProperty.call(target, key);
    const setOwn = (target, key, value) => {
      Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
      });
    };
    const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value);

    // Copiar como propriedades próprias evita que chaves como "__proto__" alterem
    // o protótipo do objeto ou que "constructor"/"toString" pareçam já cadastradas.
    Object.entries(isMap(cloudMap) ? cloudMap : {}).forEach(([key, value]) => setOwn(merged, key, value));
    Object.entries(isMap(localMap) ? localMap : {}).forEach(([key, value]) => {
      if (!hasOwn(merged, key)) {
        setOwn(merged, key, value);
        return;
      }
      if (stableStudentValue(merged[key]) === stableStudentValue(value)) return;
      if (latestReview) {
        const localAt = Number(value && value.lastReviewedAt) || 0;
        const cloudAt = Number(merged[key] && merged[key].lastReviewedAt) || 0;
        if (localAt > cloudAt) setOwn(merged, key, value);
        else if (localAt === cloudAt) conflicts.push(label);
      } else {
        conflicts.push(label);
      }
    });
    return { value: merged, conflicts };
  }

  // A ausência de uma chave tem significado: pode ser uma exclusão deliberada.
  // Sem uma base confirmada não é possível distinguir exclusão de inclusão.
  function mergeIndependentStudentVersions(local, cloud, base, srsPresetKeys = DEFAULT_SRS_PRESETS) {
    const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    const fail = conflicts => ({ ok: false, conflicts: [...new Set(conflicts)], data: null });
    if (!isMap(base)) return fail(['base comum não disponível; escolha uma versão']);
    const categories = ['favorites', 'review', 'consulted', 'errorArchive'];
    const validPresets = new Set(srsPresetKeys);
    const valid = s => isMap(s) && s.schemaVersion === 1 &&
      ['history', 'activeExams', 'studyEvents'].every(k => Array.isArray(s[k])) &&
      (s.activeExam === null || isMap(s.activeExam)) && isMap(s.srs) &&
      isMap(s.bankStudy) && categories.every(k => isMap(s.bankStudy[k])) &&
      ['dark', 'light'].includes(s.theme) && isMap(s.srsConfig) &&
      validPresets.has(s.srsConfig.preset) && Number.isInteger(s.srsConfig.batchLimit) &&
      s.srsConfig.batchLimit >= 1 && s.srsConfig.batchLimit <= 100 &&
      typeof s.srsConfig.includeUncertain === 'boolean';
    if (![base, local, cloud].every(valid)) return fail(['estrutura de versão incompatível; escolha uma versão']);
    const conflicts = [];
    const absent = Symbol('absent');
    const same = (a,b) => a === absent || b === absent
      ? a === b : stableStudentValue(a) === stableStudentValue(b);
    const choose = (before, here, there, label) => {
      if (same(here, there)) return here;
      if (same(before, here)) return there;
      if (same(before, there)) return here;
      // Duas alterações diferentes do mesmo item (inclusive remoção versus edição).
      // Não decidir por relógio do dispositivo nem descartar uma revisão silenciosamente.
      conflicts.push(label);
      return absent;
    };
    const indexRecords = (items, label) => {
      const result = new Map();
      for (const item of items) {
        if (!isMap(item) || typeof item.id !== 'string' || !item.id || result.has(item.id)) {
          conflicts.push(label + ' (ID ausente ou duplicado)');
          continue;
        }
        result.set(item.id, item);
      }
      return result;
    };
    const combine = (before, here, there, label) => {
      const result = new Map();
      const get = (map,key) => map.has(key) ? map.get(key) : absent;
      for (const key of new Set([...there.keys(), ...here.keys(), ...before.keys()])) {
        const value = choose(get(before,key), get(here,key), get(there,key), label);
        if (value !== absent) result.set(key,value);
      }
      return result;
    };
    const merged = { history:[], activeExams:[], activeExam:null };
    // Uma sessão é uma entidade única durante todo seu ciclo de vida. Mesclar
    // separadamente as três coleções confundiria concluir/interromper com excluir.
    const indexSessions = state => {
      const result = new Map();
      for (const [slot,items] of Object.entries({
        history:state.history, activeExams:state.activeExams, activeExam:state.activeExam ? [state.activeExam] : []
      })) {
        for (const [id,record] of indexRecords(items,'sessão inválida')) {
          if (result.has(id)) conflicts.push('mesma sessão em estados incompatíveis');
          else result.set(id,{slot,record});
        }
      }
      return result;
    };
    for (const {slot,record} of combine(...[base,local,cloud].map(indexSessions),'mesma sessão alterada nos dois dispositivos').values()) {
      if (slot === 'activeExam') {
        if (merged.activeExam) conflicts.push('sessão ativa alterada nos dois dispositivos');
        else merged.activeExam=record;
      } else merged[slot].push(record);
    }
    if (merged.activeExams.length > 30) conflicts.push('limite de 30 sessões interrompidas excedido');
    const eventLabel='mesmo compromisso alterado nos dois dispositivos';
    merged.studyEvents=[...combine(...[base,local,cloud].map(s=>indexRecords(s.studyEvents,eventLabel)),eventLabel).values()];
    const mergeMaps = (b,l,c,label) => Object.fromEntries(combine(...[b,l,c].map(m => new Map(Object.entries(m))),label));
    merged.srs = mergeMaps(base.srs,local.srs,cloud.srs,'mesma revisão SRS alterada nos dois dispositivos');
    merged.bankStudy = Object.fromEntries(categories.map(k => [
      k, mergeMaps(base.bankStudy[k],local.bankStudy[k],cloud.bankStudy[k],'mesmo registro de estudo ('+k+') alterado nos dois dispositivos')
    ]));
    merged.theme = choose(base.theme,local.theme,cloud.theme,'preferência de tema alterada');
    merged.srsConfig = {};
    for (const key of ['preset','batchLimit','includeUncertain']) {
      merged.srsConfig[key] = choose(base.srsConfig[key],local.srsConfig[key],cloud.srsConfig[key],'preferência SRS alterada nos dois dispositivos');
    }
    if (conflicts.length) return fail(conflicts);
    merged.schemaVersion = 1;
    merged.uiThemeVersion = 2;
    merged.updatedAt = Math.max(Date.now(), Number(local.updatedAt) || 0, Number(cloud.updatedAt) || 0) + 1;
    return { ok:true, conflicts:[], data:merged };
  }

  function measureJsonBytes(value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('O estado não pôde ser serializado como JSON.');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(serialized).length;
    return unescape(encodeURIComponent(serialized)).length;
  }

  return Object.freeze({
    stableStudentValue,
    mergeStudentRecords,
    mergeStudentMap,
    mergeIndependentStudentVersions,
    measureJsonBytes
  });
});
