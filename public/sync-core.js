/* Pure synchronization helpers shared by the browser app and Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EstudoSyncCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_SRS_PRESETS = ['default', 'intensive', 'longterm'];

  function stableStudentValue(value) {
    if (Array.isArray(value)) return '[' + value.map(stableStudentValue).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map((key) =>
        JSON.stringify(key) + ':' + stableStudentValue(value[key])
      ).join(',') + '}';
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

  function mergeIndependentStudentVersions(localState, cloudState, srsPresetKeys = DEFAULT_SRS_PRESETS) {
    const local = localState && typeof localState === 'object' ? localState : {};
    const cloud = cloudState && typeof cloudState === 'object' ? cloudState : {};
    const validPresets = new Set(Array.isArray(srsPresetKeys) ? srsPresetKeys : DEFAULT_SRS_PRESETS);
    const merged = { ...cloud };
    const conflicts = [];

    const history = mergeStudentRecords(local.history, cloud.history, 'id',
      'the same completed simulation changed on both devices');
    const saved = mergeStudentRecords(local.activeExams, cloud.activeExams, 'id',
      'the same saved session changed on both devices');
    const events = mergeStudentRecords(local.studyEvents, cloud.studyEvents, 'id',
      'the same calendar item changed on both devices');
    conflicts.push(...history.conflicts, ...saved.conflicts, ...events.conflicts);
    merged.history = history.value;
    merged.activeExams = saved.value;
    merged.studyEvents = events.value;
    if (merged.activeExams.length > 30) conflicts.push('the combined saved sessions exceed the limit of 30');

    const localActive = local.activeExam || null;
    const cloudActive = cloud.activeExam || null;
    if (stableStudentValue(localActive) !== stableStudentValue(cloudActive)) {
      conflicts.push('an active simulation changed on both devices');
    } else {
      merged.activeExam = cloudActive;
    }

    const srs = mergeStudentMap(local.srs, cloud.srs,
      'the same SRS entry changed with equal review timestamps', true);
    conflicts.push(...srs.conflicts);
    merged.srs = srs.value;

    const localBankStudy = local.bankStudy && typeof local.bankStudy === 'object' ? local.bankStudy : {};
    const cloudBankStudy = cloud.bankStudy && typeof cloud.bankStudy === 'object' ? cloud.bankStudy : {};
    merged.bankStudy = {};
    ['favorites', 'review', 'consulted', 'errorArchive'].forEach((category) => {
      const itemMap = mergeStudentMap(
        localBankStudy[category],
        cloudBankStudy[category],
        'the same ' + category + ' marker changed on both devices',
        category === 'errorArchive'
      );
      conflicts.push(...itemMap.conflicts);
      merged.bankStudy[category] = itemMap.value;
    });

    const defaultSrsConfig = { preset: 'default', batchLimit: 15, includeUncertain: true };
    const normalizeSrsConfig = (value) => ({
      preset: value && validPresets.has(value.preset) ? value.preset : 'default',
      batchLimit: Math.min(100, Math.max(1, Number(value && value.batchLimit) || 15)),
      includeUncertain: !value || value.includeUncertain !== false
    });
    const localPreferences = {
      theme: local.theme === 'light' ? 'light' : 'dark',
      srsConfig: normalizeSrsConfig(local.srsConfig || defaultSrsConfig)
    };
    const cloudPreferences = {
      theme: cloud.theme === 'light' ? 'light' : 'dark',
      srsConfig: normalizeSrsConfig(cloud.srsConfig || defaultSrsConfig)
    };
    ['theme', 'srsConfig'].forEach((key) => {
      if (stableStudentValue(localPreferences[key]) !== stableStudentValue(cloudPreferences[key])) {
        conflicts.push('the ' + key + ' preference changed');
      } else {
        merged[key] = cloudPreferences[key];
      }
    });

    merged.schemaVersion = Math.max(Number(local.schemaVersion) || 1, Number(cloud.schemaVersion) || 1);
    merged.uiThemeVersion = 2;
    merged.updatedAt = Math.max(Date.now(), Number(local.updatedAt) || 0, Number(cloud.updatedAt) || 0) + 1;

    return conflicts.length
      ? { ok: false, conflicts: Array.from(new Set(conflicts)), data: null }
      : { ok: true, conflicts: [], data: merged };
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
