// Shared Typert RPC invocation descriptors for localmcp-dsh-session-bridge (Host + Client).

export const PACKAGE_NAME = 'localmcp-dsh-session-bridge';
export const REMOTE_SERVICE_NAME = 'localmcpBridge';

const passthroughCodec = { mode: 'src-json' };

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
          codec: passthroughCodec,
        }]
      : [],
    result: passthroughCodec,
  };
}

export const BRIDGE_REMOTE_INVOCATIONS = [
  makeUnary('getState', false),
  makeUnary('getToken', false),
  makeUnary('bindSession', true),
  makeUnary('setAutoMode', false),
  makeUnary('unbind', false),
  makeUnary('rotateToken', false),
  makeUnary('clearRecentCalls', false),
];
