import {createRequire} from 'node:module';
export interface WindowsJob { attach(pid:number):void; active():number; terminate():void; close():void }
/** Loaded only on Windows. Anonymous handles are non-inheritable; breakaway is not enabled. */
export function createWindowsJob():WindowsJob {
  if(process.platform!=='win32')throw new Error('windows_job_unavailable');
  const koffi=createRequire(import.meta.url)('koffi') as typeof import('koffi');
  const kernel=koffi.load('kernel32.dll');
  const create=kernel.func('void * __stdcall CreateJobObjectW(void *attributes, void *name)');
  const set=kernel.func('int __stdcall SetInformationJobObject(void *job, uint32_t kind, void *info, uint32_t size)');
  const query=kernel.func('int __stdcall QueryInformationJobObject(void *job, uint32_t kind, void *info, uint32_t size, void *returned)');
  const open=kernel.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const assign=kernel.func('int __stdcall AssignProcessToJobObject(void *job, void *process)');
  const terminate=kernel.func('int __stdcall TerminateJobObject(void *job, uint32_t code)');
  const close=kernel.func('int __stdcall CloseHandle(void *handle)');
  const basic=koffi.struct({PerProcessUserTimeLimit:'int64_t',PerJobUserTimeLimit:'int64_t',LimitFlags:'uint32_t',MinimumWorkingSetSize:'size_t',MaximumWorkingSetSize:'size_t',ActiveProcessLimit:'uint32_t',Affinity:'uintptr_t',PriorityClass:'uint32_t',SchedulingClass:'uint32_t'});
  const io=koffi.struct({ReadOperationCount:'uint64_t',WriteOperationCount:'uint64_t',OtherOperationCount:'uint64_t',ReadTransferCount:'uint64_t',WriteTransferCount:'uint64_t',OtherTransferCount:'uint64_t'});
  const extended=koffi.struct({BasicLimitInformation:basic,IoInfo:io,ProcessMemoryLimit:'size_t',JobMemoryLimit:'size_t',PeakProcessMemoryUsed:'size_t',PeakJobMemoryUsed:'size_t'});
  const accounting=koffi.struct({TotalUserTime:'int64_t',TotalKernelTime:'int64_t',ThisPeriodTotalUserTime:'int64_t',ThisPeriodTotalKernelTime:'int64_t',TotalPageFaultCount:'uint32_t',TotalProcesses:'uint32_t',ActiveProcesses:'uint32_t',TotalTerminatedProcesses:'uint32_t'});
  const handle=create(null,null);if(!handle)throw new Error('windows_job_create_failed');
  let closed=false;
  const limits=Buffer.alloc(koffi.sizeof(extended));limits.writeUInt32LE(0x2000,koffi.offsetof(basic,'LimitFlags'));
  if(!set(handle,9,limits,limits.length)){close(handle);throw new Error('windows_job_configure_failed');}
  return {
    attach(pid){
      if(closed||!Number.isSafeInteger(pid)||pid<=0)throw new Error('windows_job_assign_failed');
      const processHandle=open(0x0101,0,pid);if(!processHandle)throw new Error('windows_job_assign_failed');
      try{if(!assign(handle,processHandle))throw new Error('windows_job_assign_failed');}finally{close(processHandle);}
    },
    active(){
      if(closed)throw new Error('windows_job_closed');
      const data=Buffer.alloc(koffi.sizeof(accounting));if(!query(handle,1,data,data.length,null))throw new Error('windows_job_query_failed');
      return data.readUInt32LE(koffi.offsetof(accounting,'ActiveProcesses'));
    },
    terminate(){if(closed||!terminate(handle,1))throw new Error('windows_job_terminate_failed');},
    close(){if(!closed){if(!close(handle))throw new Error('windows_job_close_failed');closed=true;}},
  };
}
