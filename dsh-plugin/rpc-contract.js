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
          codec: strictCodec(`${PACKAGE_NAME}#${method}Request`, parseJsonObject),
        }]
      : [],
    result: strictCodec(`${PACKAGE_NAME}#${method}Result`, parseJsonObject),
  };
}

export const BRIDGE_REMOTE_INVOCATIONS = [
  makeUnary('getState', false),
  makeUnary('getToken', false),
  makeUnary('exposeSession', true),
  makeUnary('removeSession', true),
  makeUnary('setDefaultSession', true),
  makeUnary('renameSessionAlias', true),
  makeUnary('clearExposed', false),
  makeUnary('bindSession', true),
  makeUnary('unbind', false),
  makeUnary('rotateToken', false),
  makeUnary('clearRecentCalls', false),
  makeUnary('setSyncMode', true),
  makeUnary('clearHandoff', true),
];
