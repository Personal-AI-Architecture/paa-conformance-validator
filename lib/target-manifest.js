const path = require('node:path');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function targetDescriptor(manifest, manifestPath, { requireLive = false } = {}) {
  if (!isObject(manifest)) throw new Error('Target manifest must be a JSON object.');
  if (manifest.root !== undefined && !isNonemptyString(manifest.root)) {
    throw new Error('Target manifest root must be a nonempty path.');
  }
  const { live } = manifest;
  if (live !== undefined && !isObject(live)) throw new Error('Target manifest live must be an object.');
  if ((requireLive || live !== undefined) && !isNonemptyString(live?.start)) {
    throw new Error('Target manifest must define live.start as a nonempty command.');
  }
  for (const field of ['preference_path', 'export_path']) {
    const value = live?.[field];
    if (value !== undefined && (typeof value !== 'string' || !value.startsWith('/') ||
        value.startsWith('//') || /[\\#\u0000-\u0020\u007f]/.test(value))) {
      throw new Error(`Target manifest live.${field} must be a path on the target origin.`);
    }
  }
  return { root: path.resolve(path.dirname(manifestPath), manifest.root ?? '.'),
    start: live?.start, preferencePath: live?.preference_path, exportPath: live?.export_path };
}

function assertContainerImage(image) {
  if (image !== undefined && (typeof image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(image))) {
    throw new Error('Docker image must be a valid image reference.');
  }
}

module.exports = { targetDescriptor, assertContainerImage };
