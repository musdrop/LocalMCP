// Shared Typert RPC invocation descriptors for localmcp-dsh-session-bridge (Host + Client).

export const PACKAGE_NAME = 'localmcp-dsh-session-bridge';
export const REMOTE_SERVICE_NAME = 'localmcpBridge';

function strictCodec(typeSymbol, parse) {
  const schema = { parse };
  return { mode: 'strict', typeSymbol, create: () => schema };
}

function parseJsonObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected JSON object');
  }
  return value;
}

function checkOptionalString(obj, key, method) {
  if (obj[key] !== undefined && typeof obj[key] !== 'string') {
    throw new TypeError(`${method}: expected "${key}" to be a string`);
  }
}

function checkOptionalBoolean(obj, key, method) {
  if (obj[key] !== undefined && typeof obj[key] !== 'boolean') {
    throw new TypeError(`${method}: expected "${key}" to be a boolean`);
  }
}

function checkOptionalNumber(obj, key, method) {
  if (obj[key] !== undefined && obj[key] !== null && (typeof obj[key] !== 'number' || !Number.isFinite(obj[key]))) {
    throw new TypeError(`${method}: expected "${key}" to be a finite number`);
  }
}

const REQUEST_VALIDATORS = {
  exposeSession(v) {
    checkOptionalString(v, 'sessionId', 'exposeSession');
    checkOptionalBoolean(v, 'makeDefault', 'exposeSession');
    checkOptionalString(v, 'alias', 'exposeSession');
  },
  removeSession(v) {
    checkOptionalString(v, 'sessionId', 'removeSession');
  },
  setDefaultSession(v) {
    checkOptionalString(v, 'sessionId', 'setDefaultSession');
  },
  renameSessionAlias(v) {
    checkOptionalString(v, 'sessionId', 'renameSessionAlias');
    checkOptionalString(v, 'alias', 'renameSessionAlias');
  },
  bindSession(v) {
    checkOptionalString(v, 'sessionId', 'bindSession');
  },
  refreshCdpModels(v) {
    checkOptionalString(v, 'sessionId', 'refreshCdpModels');
  },
  focusCdpTab(v) {
    checkOptionalString(v, 'sessionId', 'focusCdpTab');
  },
  unbindCdpSession(v) {
    checkOptionalString(v, 'sessionId', 'unbindCdpSession');
  },
  setAuxRouting(v) {
    checkOptionalString(v, 'mode', 'setAuxRouting');
    checkOptionalString(v, 'provider', 'setAuxRouting');
    checkOptionalString(v, 'model', 'setAuxRouting');
    checkOptionalBoolean(v, 'tabFallback', 'setAuxRouting');
  },
  syncCdpSession(v) {
    checkOptionalString(v, 'sessionId', 'syncCdpSession');
    checkOptionalString(v, 'mode', 'syncCdpSession');
    checkOptionalString(v, 'syncToken', 'syncCdpSession');
    checkOptionalString(v, 'waitId', 'syncCdpSession');
  },
  getCdpActivity(v) {
    for (const key of ['sessionId', 'id', 'syncToken']) checkOptionalString(v, key, 'getCdpActivity');
    if (!v.sessionId || !!v.id === !!v.syncToken) throw new TypeError('Expected a session and one activity reference');
  },
  updateSettings(v) {
    checkOptionalString(v, 'cdpUrl', 'updateSettings');
    checkOptionalString(v, 'mcpMentionName', 'updateSettings');
    checkOptionalString(v, 'chromeBin', 'updateSettings');
    checkOptionalString(v, 'chromeProfileDir', 'updateSettings');
    checkOptionalString(v, 'profileMigrationTarget', 'updateSettings');
    checkOptionalNumber(v, 'port', 'updateSettings');
    checkOptionalNumber(v, 'replyTimeoutMinutes', 'updateSettings');
    checkOptionalNumber(v, 'postToolTimeoutMinutes', 'updateSettings');
    checkOptionalNumber(v, 'tabIdleMinutes', 'updateSettings');
    checkOptionalNumber(v, 'maxManagedTabs', 'updateSettings');
  },
};

function makeRequestParser(method) {
  const validator = Object.prototype.hasOwnProperty.call(REQUEST_VALIDATORS, method)
    ? REQUEST_VALIDATORS[method]
    : null;
  return (value) => {
    const obj = parseJsonObject(value);
    if (validator) validator(obj);
    return obj;
  };
}

function makeUnary(method, hasRequest = false) {
  return {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method,
    invocation: { kind: 'direct' },
    parameters: hasRequest
      ? [{
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: strictCodec(`${PACKAGE_NAME}#${method}Request`, makeRequestParser(method)),
        }]
      : [],
    result: strictCodec(`${PACKAGE_NAME}#${method}Result`, parseJsonObject),
  };
}

export const BRIDGE_RPC_METHODS = [
  ['getState', false],
  ['getToken', false],
  ['exposeSession', true],
  ['removeSession', true],
  ['setDefaultSession', true],
  ['renameSessionAlias', true],
  ['clearExposed', false],
  ['bindSession', true],
  ['unbind', false],
  ['rotateToken', false],
  ['clearRecentCalls', false],
  ['launchCdpBrowser', false],
  ['refreshCdpModels', true],
  ['focusCdpTab', true],
  ['unbindCdpSession', true],
  ['setAuxRouting', true],
  ['syncCdpSession', true],
  ['getCdpActivity', true],
  ['updateSettings', true],
];

export function buildBridgeRemoteInvocations(methods = BRIDGE_RPC_METHODS) {
  return methods.map(([method, hasRequest]) => makeUnary(method, hasRequest));
}

export const BRIDGE_REMOTE_INVOCATIONS = buildBridgeRemoteInvocations(BRIDGE_RPC_METHODS);
