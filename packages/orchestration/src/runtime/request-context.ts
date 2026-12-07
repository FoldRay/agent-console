import { AsyncLocalStorage } from 'node:async_hooks';
export const requestContext=new AsyncLocalStorage<{actor:string;authorize?:()=>void}>();
export const currentActor=()=>requestContext.getStore()?.actor??'local-demo';
export const authorizeMutation=()=>requestContext.getStore()?.authorize?.();
