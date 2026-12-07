/** Only inert raster/video formats are served inline; never trust a provider MIME header. */
export function artifactMediaType(data:Buffer):string|null{
 if(data.length>=8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(data.length>=3&&data[0]===255&&data[1]===216&&data[2]===255)return 'image/jpeg';
 if(['GIF87a','GIF89a'].includes(data.subarray(0,6).toString('ascii')))return 'image/gif';
 if(data.length>=12&&data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP')return 'image/webp';
 if(data.length>=12&&data.toString('ascii',4,8)==='ftyp'&&/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(data.toString('ascii',8,12)))return 'video/mp4';
 if(data.length>=4&&data.subarray(0,4).equals(Buffer.from([26,69,223,163]))&&data.subarray(0,4096).includes(Buffer.from('webm')))return 'video/webm';
 return null;
}
export function artifactByteRange(header:string|undefined,size:number):{start:number;end:number}|null{
 if(header===undefined)return null;
 const m=/^bytes=(\d*)-(\d*)$/.exec(header);
 if(!m||(!m[1]&&!m[2])||!size)throw Error('artifact_range_invalid');
 let start:number,end:number;
 if(!m[1]){const suffix=Number(m[2]);if(!Number.isSafeInteger(suffix)||suffix<1)throw Error('artifact_range_invalid');start=Math.max(0,size-suffix);end=size-1;}
 else{start=Number(m[1]);end=m[2]?Number(m[2]):size-1;}
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=size||end<start)throw Error('artifact_range_invalid');
 return {start,end:Math.min(end,size-1)};
}
