import { spawn } from 'node:child_process';
import {spawnWindowsJobProcess} from './windows-job-process.ts';
export interface NativeExit { code: number | null; signal: string | null; spawnFailed: boolean }
export interface NativeStop extends NativeExit { stopBoundary: 'process_group'|'native_child'|'windows_job' }
/** A POSIX process group covers inherited children, not descendants that detach themselves. */
export function spawnJsonProcess(file: string, args: readonly string[], cwd: string, environment?:Readonly<Record<string,string>>) {
  const grouped=process.platform==='darwin'||process.platform==='linux';
  const windows=process.platform==='win32'?spawnWindowsJobProcess(file,args,cwd,environment):undefined;
  const child = windows?.child??spawn(file, [...args], { cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    detached:grouped,
    ...(environment?{env:{...process.env,...environment}}:{}) });
  let broken = false; let spawnFailed = false; let stderrBytes = 0;
  let diagnosticWindow = '', stateUnavailable = false;
  child.stdin.on('error', () => { broken = true; });
  child.on('error', () => { broken = true; spawnFailed = true; });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    // Retain only a bounded matching window; never project native stderr or local configuration.
    const text = chunk.toString('utf8');
    stateUnavailable ||= (diagnosticWindow + text).includes('failed to initialize sqlite state runtime');
    diagnosticWindow = (diagnosticWindow + text).slice(-256);
  });
  child.stdout.setEncoding('utf8');
  const exit = windows?.exit??new Promise<NativeExit>(resolve => child.once('close', (code, signal) => resolve({ code, signal, spawnFailed })));
  let groupGone=false,termination:Promise<NativeStop>|undefined;
  function groupStatus():'alive'|'gone'|'unknown' {
    if(windows)return windows.status();
    if(!grouped||groupGone||child.pid===undefined)return 'gone';
    try{process.kill(-child.pid,0);return 'alive';}
    catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH'){groupGone=true;return 'gone';}return 'unknown';}
  }
  function signal(signal:NodeJS.Signals):void {
    if(windows){windows.terminate();return;}
    if(grouped){
      if(groupGone||child.pid===undefined)return;
      try{process.kill(-child.pid!,signal);}
      catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')groupGone=true;else throw new Error('native_stop_unconfirmed',{cause:error});}
    }else if(child.exitCode===null&&child.signalCode===null)child.kill(signal);
  }
  const maxBytes = 1024 * 1024;
  async function* messages(): AsyncGenerator<unknown> {
    let buffer = '';
    for await (const chunk of child.stdout) {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(line) > maxBytes) throw new Error('native_line_limit');
        if (line.trim()) yield JSON.parse(line);
      }
      if (Buffer.byteLength(buffer) > maxBytes) throw new Error('native_line_limit');
    }
    if (buffer.trim()) throw new Error('native_truncated_line');
  }
  async function wait(ms: number): Promise<NativeStop> {
    if(!Number.isSafeInteger(ms)||ms<1)throw new Error('invalid_native_wait');
    const deadline=performance.now()+ms;
    let timer: ReturnType<typeof setTimeout>;
    let result:NativeExit;
    try { result=await Promise.race([exit, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('native_exit_timeout')), ms); })]); }
    finally { clearTimeout(timer!); }
    while(groupStatus()!=='gone'){
      const remaining=deadline-performance.now();if(remaining<=0)throw new Error('native_stop_unconfirmed');
      await new Promise(resolve=>setTimeout(resolve,Math.min(25,remaining)));
    }
    windows?.confirm();
    return {...result,stopBoundary:windows?'windows_job':grouped?'process_group':'native_child'};
  }
  return {
    pid: child.pid, messages: messages(), exit,
    send(message: unknown): void {
      const line = JSON.stringify(message) + '\n';
      if (broken || child.stdin.destroyed || Buffer.byteLength(line) + child.stdin.writableLength > maxBytes) throw new Error('native_send_unavailable');
      child.stdin.write(line);
    },
    sendPrompt(prompt: string): void {
      if (broken || child.stdin.destroyed || Buffer.byteLength(prompt) + child.stdin.writableLength > maxBytes) throw new Error('native_send_unavailable');
      child.stdin.end(prompt);
    },
    endInput(): void { child.stdin.end(); },
    stderrBytes: () => stderrBytes,
    failureReason: () => stateUnavailable ? 'native_state_unavailable' : windows?.failureReason()??(spawnFailed ? 'native_spawn_failed' : null),
    wait,
    terminate(): Promise<NativeStop> {
      return termination??=(async()=>{
        // Signal errors are not evidence either way; bounded observation still decides.
        try{signal('SIGTERM');}catch{}
        try { return await wait(2000); }
        catch { try{signal('SIGKILL');}catch{} return await wait(3000); }
      })();
    },
  };
}
