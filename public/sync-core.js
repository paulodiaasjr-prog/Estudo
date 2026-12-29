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
        if (!isMap(item) || typeof item.id !== 'string' || !item.id.trim() || result.has(item.id)) {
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

  // Estima o tamanho UTF-8 da representação `jsonb::text` do PostgreSQL, que
  // insere um espaço após cada `:` e `,` em objetos e arrays (expansão típica de 10%-25%).
  function measurePostgresJsonbTextBytes(value) {
    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    const strBytes = (str) => {
      if (!/[^\x00-\x7f]/.test(str)) return str.length;
      return encoder ? encoder.encode(str).length : unescape(encodeURIComponent(str)).length;
    };
    const walk = (node) => {
      if (node === null || node === undefined) return 4; // 'null'
      const t = typeof node;
      if (t === 'boolean') return node ? 4 : 5;
      if (t === 'number') return Number.isFinite(node) ? String(node).length : 4;
      if (t === 'string') return strBytes(JSON.stringify(node));
      if (t !== 'object') return 4;
      if (typeof node.toJSON === 'function') return walk(node.toJSON());
      if (Array.isArray(node)) {
        let bytes = 2; // '[]'
        for (let i = 0; i < node.length; i++) {
          if (i > 0) bytes += 2; // ', '
          const el = node[i];
          bytes += (el === undefined || typeof el === 'function' || typeof el === 'symbol') ? 4 : walk(el);
        }
        return bytes;
      }
      let bytes = 2; // '{}'
      let count = 0;
      for (const key of Object.keys(node)) {
        const val = node[key];
        if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
        if (count > 0) bytes += 2; // ', '
        bytes += strBytes(JSON.stringify(key)) + 2 + walk(val); // key + ': ' + val
        count++;
      }
      return bytes;
    };
    if (value === undefined) throw new TypeError('O estado não pôde ser serializado como JSON.');
    return walk(value);
  }

  // Normaliza erros retornados pelo cliente Supabase/PostgREST preservando o status HTTP
  // do objeto resposta (ex.: HTTP 413 onde res.status = 413 mas res.error não traz .status).
  function normalizeRpcError(error, httpStatus = 0, statusText = '') {
    const status = Number(httpStatus) || 0;
    if (!error) {
      if (status === 413) {
        return Object.assign(new Error(statusText || 'Payload Too Large'), {
          status: 413,
          statusText: statusText || 'Payload Too Large'
        });
      }
      return null;
    }
    if (typeof error === 'object' && status > 0 && error.status == null && error.statusCode == null) {
      return Object.assign(new Error(error.message || statusText || ('HTTP ' + status)), error, {
        status,
        statusText: error.statusText || statusText || ''
      });
    }
    return error;
  }

  // Distingue rejeições permanentes do servidor (ex.: limite de 8 MiB / SQLSTATE 22023 / HTTP 413)
  // de falhas transitórias de rede, 5xx ou expiração de autenticação (401/42501).
  function isPermanentSyncRejection(err, httpStatus = 0) {
    if (!err || typeof err !== 'object') {
      if (Number(httpStatus) === 413) return { permanent: true, oversized: true, code: '413' };
      return { permanent: false, oversized: false, code: null };
    }
    const rawCode = err.code != null ? String(err.code).trim() : '';
    const code = rawCode || null;
    const status = Number(err.status || err.statusCode || httpStatus) || 0;
    const msg = String(err.message || err.details || err.hint || '');
    if (status === 401 || status === 403 || code === '42501') {
      return { permanent: false, oversized: false, code };
    }
    const oversizedPattern = /8\s*mib|excede o limite|grande demais|payload too large|entity too large|request body too large/i;
    const invalidPayloadPattern = /estado pessoal é inválido|versão.*é inválida|invalid input syntax for type json/i;
    if (status === 413) {
      return { permanent: true, oversized: true, code: code || '413' };
    }
    if (code === '22023' || code === '22P02' || code === '23514') {
      return { permanent: true, oversized: oversizedPattern.test(msg) || (code === '22023' && !msg), code };
    }
    if ((status === 400 || status === 422) && (oversizedPattern.test(msg) || invalidPayloadPattern.test(msg))) {
      return { permanent: true, oversized: oversizedPattern.test(msg), code: code || String(status) };
    }
    return { permanent: false, oversized: false, code };
  }

  function computeStudentSnapshotDigest(value) {
    const str = JSON.stringify(stableStudentValue(value || {})) || '';
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (ch + ((i & 0xff) << 1));
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + ':' + str.length;
  }

  return Object.freeze({
    stableStudentValue,
    mergeStudentRecords,
    mergeStudentMap,
    mergeIndependentStudentVersions,
    measureJsonBytes,
    measurePostgresJsonbTextBytes,
    normalizeRpcError,
    isPermanentSyncRejection,
    computeStudentSnapshotDigest
  });
});
