export function isTransientReadError(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!(error instanceof Error) || !('status' in error) || typeof error.status !== 'number') return false;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  async function read(target: string, input?: unknown) {
    const response = await fetch(target, {
      method:input === undefined ? 'GET' : 'POST',
      ...(input !== undefined && {
        headers:{'Content-Type':'application/json','X-Fleet-Request-Id':crypto.randomUUID()},
        body:JSON.stringify(input),
      }),
      signal:AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data === null) {
      const code = data?.error ?? 'request_failed';
      const definitive = response.status >= 400 && response.status < 500 && code !== 'worker_gateway_unavailable' && code !== 'worker_lease_lost';
      throw Object.assign(new Error(code),{status:response.status},definitive ? {definitive:true} : {});
    }
    return data;
  }
  const data = await read(path,body);
  if (body === undefined || !data?.control) return data;
  const {id,state} = data.control;
  if (state !== 'pending' || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('invalid_control_receipt');
  // An accepted write is durable. Only its receipt is retried.
  const deadline = Date.now()+30000;
  while (Date.now() < deadline) {
    await new Promise(resolve=>setTimeout(resolve,500));
    let receipt;
    try { receipt = await read('/api/controls/'+id); }
    catch (error) {
      if (isTransientReadError(error)) continue;
      throw error;
    }
    if (receipt.id !== id) throw Error('invalid_control_receipt');
    if (receipt.state === 'applied') return receipt.result;
    if (receipt.state === 'rejected') throw Object.assign(Error(receipt.error ?? 'request_failed'),{definitive:true});
    if (receipt.state !== 'pending') throw Error('invalid_control_receipt');
  }
  throw Error('control_wait_timeout');
}
