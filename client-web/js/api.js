// REST "control plane": accounts, user list, groups. The chat itself runs over Protocol A or B.
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.msg || `HTTP ${status}`);
    this.status = status;
    this.code = body?.code;
  }
}

async function call(method, path, { token, body } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export const api = {
  register: (username, auth, pubkey) => call('POST', '/api/register', { body: { username, auth, pubkey } }),
  login: (username, auth, pubkey) => call('POST', '/api/login', { body: { username, auth, pubkey } }),
  logout: (token) => call('POST', '/api/logout', { token }).catch(() => null),
  me: (token) => call('GET', '/api/me', { token }),
  users: (token) => call('GET', '/api/users', { token }),
  groups: (token) => call('GET', '/api/groups', { token }),
  createGroup: (token, name, members) => call('POST', '/api/groups', { token, body: { name, members } }),
  info: () => call('GET', '/api/info'),
};
