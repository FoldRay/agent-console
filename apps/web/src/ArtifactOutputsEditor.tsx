import {Alert,Button,Checkbox,Input,Typography} from 'antd';
import {DeleteOutlined,PlusOutlined} from '@ant-design/icons';
import {parseArtifactOutputs} from '@agent-console/contracts';
import type {ArtifactOutput} from '@agent-console/contracts';
export function invalidArtifactOutputs(value:ArtifactOutput[]|undefined) {
  try { parseArtifactOutputs(value); return false; } catch { return true; }
}
export function ArtifactOutputsEditor({value=[],onChange}:{value?:ArtifactOutput[]|undefined;onChange:(value:ArtifactOutput[])=>void}){
 const invalid=invalidArtifactOutputs(value);
 return <div className="artifact-output-editor">
  <Typography.Text type="secondary">已包含必需的 result.md 摘要。额外文件使用工作区相对路径；最多添加31个。</Typography.Text>
  {value.map((output,index)=><div className="artifact-output-row" key={index}>
   <Input aria-label={`输出文件 ${index+1}`} placeholder="例如 src/main.ts" value={output.path} onChange={event=>onChange(value.map((item,i)=>i===index?{...item,path:event.target.value}:item))}/>
   <Checkbox aria-label={`输出文件 ${index+1} 必需`} checked={output.required} onChange={event=>onChange(value.map((item,i)=>i===index?{...item,required:event.target.checked}:item))}>必需</Checkbox>
   <Button type="text" icon={<DeleteOutlined/>} aria-label={`移除输出文件 ${index+1}`} onClick={()=>onChange(value.filter((_,i)=>i!==index))}/>
  </div>)}
  {invalid&&<Alert type="error" showIcon title="请填写有效且不重复的相对文件路径" description="不要使用隐藏文件、凭据文件、通配符或上级目录；result.md 已自动包含。"/>}
  <Button type="dashed" icon={<PlusOutlined/>} disabled={value.length>=31} onClick={()=>onChange([...value,{path:'',required:true}])}>添加输出文件</Button>
 </div>;
}
