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
  ['refreshCdpModels', false],
  ['focusCdpTab', true],
  ['unbindCdpSession', true],
  ['setAuxRouting', true],
  ['syncCdpSession', true],
];

export function buildBridgeRemoteInvocations(methods = BRIDGE_RPC_METHODS) {
  return methods.map(([method, hasRequest]) => makeUnary(method, hasRequest));
}

export const BRIDGE_REMOTE_INVOCATIONS = buildBridgeRemoteInvocations(BRIDGE_RPC_METHODS);
