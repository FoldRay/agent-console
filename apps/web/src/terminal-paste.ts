import { TERMINAL_IMAGE_BYTES, TERMINAL_IMAGE_CHUNK, terminalImageTypes } from '@agent-console/contracts';
import type { TerminalImageError, TerminalImageType } from '@agent-console/contracts';

const imageErrors = {
  invalid: '图片格式与文件内容不匹配，请重新复制图片。',
  limit: '此终端的图片附件空间已满。',
  write: '设备无法保存图片，请检查可用空间后重试。',
};

// Input is ordered on this socket only. A reconnect must never replay a pending paste or Enter.
export function terminalPaste(socket: WebSocket, supportsImages: boolean, notify: (message: string, inProgress?: boolean) => void) {
  let closed = false, uploading = false;
  const queue: Array<File | string> = [];
  let acknowledge: ((error?: TerminalImageError | 'closed') => void) | undefined;

  function input(text: string) {
    if (socket.readyState !== WebSocket.OPEN) return;
    for (const data of text.match(/[\s\S]{1,8192}/gu) ?? []) socket.send(JSON.stringify({type:'input',data}));
  }

  async function upload(file: File) {
    if (!terminalImageTypes.includes(file.type as TerminalImageType)) throw Error('支持粘贴 PNG、JPEG、GIF 或 WebP 图片。');
    if (!file.size || file.size > TERMINAL_IMAGE_BYTES) throw Error('每张粘贴图片须大于 0 字节且不能超过 5 MiB。');
    notify('正在粘贴图片…',true);
    for (let offset=0; offset<file.size; offset+=TERMINAL_IMAGE_CHUNK) {
      const bytes = new Uint8Array(await file.slice(offset, offset+TERMINAL_IMAGE_CHUNK).arrayBuffer());
      if (closed || socket.readyState !== WebSocket.OPEN) throw Error('终端已断开，请重新粘贴图片。');
      let binary = '';
      for (let start=0; start<bytes.length; start+=8192) {
        binary += String.fromCharCode(...bytes.subarray(start,start+8192));
      }
      const data = btoa(binary);
      await new Promise<void>((resolve,reject)=>{
        const timer = setTimeout(()=>{
          acknowledge = undefined;
          socket.close();
          reject(Error('设备未确认接收图片，请在重新连接后粘贴。'));
        },15000);
        acknowledge = error=>{
          clearTimeout(timer);
          acknowledge = undefined;
          if (error) reject(Error(error === 'closed' ? '终端已断开，请重新粘贴图片。' : imageErrors[error]));
          else resolve();
        };
        try { socket.send(JSON.stringify({type:'image',size:file.size,mime:file.type,offset,data})); }
        catch { acknowledge('closed'); }
      });
    }
  }

  async function drain() {
    if (uploading) return;
    uploading = true;
    try {
      while (!closed && queue.length) {
        const item = queue.shift()!;
        if (typeof item==='string') input(item);
        else await upload(item);
      }
      if (!closed) notify('');
    } catch (error) {
      const hadInput = queue.length > 0;
      queue.length = 0;
      const reason = error instanceof Error ? error.message : '图片粘贴失败，请重试。';
      if (!closed) notify(reason + (hadInput ? '后续输入未发送。' : ''));
    } finally { uploading = false; }
  }

  return {
    text(data: string) { if (!closed) { if (uploading) queue.push(data); else input(data); } },
    images(files: File[]) {
      if (closed) return;
      if (!supportsImages) { notify('当前终端连接不支持图片粘贴，请更新服务端和设备客户端。'); return; }
      queue.push(...files);
      void drain();
    },
    ack(error?: TerminalImageError) { acknowledge?.(error); },
    close() { closed = true; queue.length=0; acknowledge?.('closed'); return uploading; },
  };
}
