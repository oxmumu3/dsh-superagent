import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync,mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {discoverKnownWorkspaces} from '../lib/workspace.js'
test('discover only registered primary roots from v2 and v3',t=>{
 const home=realpathSync(mkdtempSync(join(tmpdir(),'board-test-')))
 t.after(()=>rmSync(home,{recursive:true,force:true}))
 const dir=join(home,'storages')
 mkdirSync(dir)
 const doc={unit:{name:'workspace',version:2},global:{workspaceIds:['w']},
  tables:{workspaces:{w:{path:dir},outside:{path:home}},environments:{e:{resources:[{kind:'dir',path:home},{kind:'dir',path:dir}]}}}}
 const paths=()=>{writeFileSync(join(dir,'workspace.json'),JSON.stringify(doc));return discoverKnownWorkspaces([],{dshHome:home}).map(row=>row.path)}
 assert.deepEqual(paths(),[dir])
 doc.unit.version=3
 doc.tables.workspaces.w.defaultEnvironmentId='e'
 assert.deepEqual(paths(),[home])
 doc.tables.environments.e.resources[0].kind='ssh'
 assert.deepEqual(paths(),[])
 doc.tables.workspaces.w.defaultEnvironmentId='stale'
 assert.deepEqual(paths(),[])
 doc.unit.version=4
 assert.deepEqual(paths(),[])
})
