import { createProject } from './project-ui';
import {test,expect,_electron as electron} from '@playwright/test';
import {mkdtemp,writeFile,readFile,mkdir,rm,stat,symlink,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {materialFixtures} from './material-fixtures';
import type {AssetRequest,AssetValue} from '../src/shared/assets';
test('PM-03 real files, frozen versions, protocol decoding and PDF worker in Windows host',async({},info)=>{
 test.skip(info.project.name==='dev','Dev host shares the existing launch smoke; built and packaged run full material chain');
 test.setTimeout(180_000);
 const profile=await mkdtemp(join(tmpdir(),'morpho-materials-')),packaged=info.project.name==='packaged';
 const app=await electron.launch({...(packaged?{executablePath:join(process.cwd(),'dist/win-unpacked/Morpho.exe')}:{}),args:[...(packaged?[]:['.']),`--user-data-dir=${profile}`],env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}});
 try{
 const page=await app.firstWindow();await expect(page.getByRole('status')).toHaveAttribute('data-status','ready');
 const select=async(path:string)=>app.evaluate(({dialog},p)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[p]});},path);
 await select(profile);await createProject(page, 'Materials', true);
 await expect(page.getByTestId('project-workbench')).toContainText('Materials');
 const list=await page.evaluate(()=>window.morpho.project({type:'list'}));if(!list.ok)throw Error(list.error.message);const project=list.value.opened![0],projectId=project.id;
 await page.getByRole('button',{name:/^资料/}).click();
 await page.getByRole('tab',{name:/^文件/}).click();
 await page.getByRole('button',{name:/^问 AI/}).click();
 const request=async(r:AssetRequest):Promise<AssetValue>=>{const result=await page.evaluate(r=>window.morpho.asset(r),r);if(!result.ok)throw Error(result.error);return result.value;};
 const fixture=await materialFixtures();await mkdir(join(project.path,'existing'));await writeFile(join(project.path,'existing','brief.md'),fixture.markdown);
 let files=(await request({type:'scan',projectId})).files!;expect(files).toHaveLength(1);const file=files[0];
 expect((await request({type:'scan',projectId})).files![0].id).toBe(file.id);
 const source={kind:'file' as const,id:file.id};const frozen=(await request({type:'freeze',projectId,source})).source!;
 await writeFile(join(project.path,file.path),'# Changed\n\nNew actual text');
 expect((await request({type:'scan',projectId})).files![0].status).toBe('changed');
 const frozenRead=await request({type:'read',projectId,source:frozen,start:2,count:1});expect(frozenRead.parts![0].text).toBe('First paragraph');expect(frozenRead.truncated).toBe(true);
 expect((await request({type:'read',projectId,source,start:2,count:1})).parts![0].text).toBe('New actual text');
 const old=(await request({type:'persist',projectId,source:frozen,reason:'history'})).asset!;
 const repeated=(await request({type:'persist',projectId,source:frozen,reason:'history'})).asset!;expect(repeated.id).toBe(old.id);
 await request({type:'release',projectId,source:frozen});expect(await readFile(join(project.path,file.path),'utf8')).toContain('Changed');
 const assets=[];
 for(const [name,bytes] of [['design.jpg',fixture.image],['pages.pdf',fixture.pdf],['notes.md',fixture.markdown]] as const){
   const outside=join(profile,name);await writeFile(outside,bytes);await select(outside);
   const importing=page.evaluate(id=>window.morpho.importFiles(id),projectId);
   await page.getByLabel('问 AI 输入',{exact:true}).fill('UI remains interactive during file preparation');
   expect((await page.evaluate(()=>window.morpho.getRuntime())).pid).toBeGreaterThan(0);
   const result=await importing;expect(result[0].ok,JSON.stringify(result)).toBe(true);if(!result[0].ok)throw Error(result[0].error);assets.push(result[0].value.asset!);
   expect(await readFile(outside)).toEqual(bytes);
 }
 await select(join(profile,'design.jpg'));const duplicate=await page.evaluate(id=>window.morpho.importFiles(id),projectId);expect(duplicate[0].ok).toBe(true);
 const db=new DatabaseSync(join(project.path,'.morpho/project.sqlite'));
 try{
 expect(db.prepare('SELECT count(*) n FROM instances').get()!.n).toBe(0);
 expect(db.prepare("SELECT count(*) n FROM project_files WHERE path LIKE '.morpho/%'").get()!.n).toBe(0);
 const image=assets[0],pdf=assets[1];
 const metadata=await request({type:'read',projectId,source:{kind:'asset',id:image.id},start:1,count:1});expect(metadata.metadata).toMatchObject({width:4000,height:6000});
 const decode=async(url:string)=>page.evaluate(async u=>{const img=new Image();img.crossOrigin='anonymous';img.src=u;await img.decode();return [img.naturalWidth,img.naturalHeight];},url);
 expect(await decode(`morpho-asset://original/${projectId}/${image.id}`)).toEqual([4000,6000]);
 expect(await decode(`morpho-asset://thumb/${projectId}/${image.id}`)).toEqual([341,512]);
 await page.getByRole('button',{name:'刷新文件',exact:true}).click();
 await page.getByTestId('project-files-list').getByRole('listitem').filter({has:page.getByText('sources/design.jpg',{exact:true})})
   .getByRole('button',{name:'读取',exact:true}).click();
 const viewer=page.getByTestId('image-viewer');
 await expect(viewer).toBeVisible();
 const previewImg=viewer.locator('img');
 await expect.poll(()=>previewImg.evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBe(4000);
 await previewImg.screenshot({path:info.outputPath('thumbnail.png')});
 await viewer.getByRole('button',{name:'关闭查看',exact:true}).click();
 await expect(viewer).toHaveCount(0);
 const caches=await readdir(join(project.path,'.morpho/cache'));expect(caches).toHaveLength(1);const cache=join(project.path,'.morpho/cache',`${image.sha256}-thumb-1.png`),mtime=(await stat(cache)).mtimeMs;
 await decode(`morpho-asset://thumb/${projectId}/${image.id}`);expect((await stat(cache)).mtimeMs).toBe(mtime);await rm(cache);await decode(`morpho-asset://thumb/${projectId}/${image.id}`);
 const pages=await request({type:'read',projectId,source:{kind:'asset',id:pdf.id},start:2,count:1});expect(pages).toMatchObject({metadata:{pages:3},start:2,end:2,truncated:true});expect(pages.parts![0].text).toContain('Second distinct page');
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://original/${randomUUID()}/${image.id}`)).toBe(403);
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://original/${projectId}/${image.id}?path=C:/Windows/win.ini`)).toBe(400);
 const scanned=await request({type:'read',projectId,source:{kind:'asset',id:pdf.id},start:3,count:1});expect(scanned.parts![0].noText).toBe(true);
 // Scan page uses indexed ordinary source, through the same parser and restricted protocol.
 files=(await request({type:'scan',projectId})).files!;const pdfFile=files.find(f=>f.assetId===pdf.id)!;
 expect(await decode(`morpho-asset://file-page/${projectId}/${pdfFile.id}/3`)).toEqual([600,450]);
 expect(await decode(`morpho-asset://page/${projectId}/${pdf.id}/3`)).toEqual([600,450]);
 const color=await page.evaluate(async u=>{const img=new Image();img.crossOrigin='anonymous';img.src=u;await img.decode();const c=document.createElement('canvas');c.width=600;c.height=450;c.getContext('2d')!.drawImage(img,0,0);return Array.from(c.getContext('2d')!.getImageData(300,225,1,1).data);},`morpho-asset://file-page/${projectId}/${pdfFile.id}/3`);expect(color[0]).toBeGreaterThan(180);expect(color[1]).toBeLessThan(60);
 const markdown=await request({type:'read',projectId,source:{kind:'asset',id:assets[2].id},start:3,count:2});expect(markdown.parts!.map(p=>p.text)).toEqual(['## Beta','Second paragraph']);
 db.exec("CREATE TRIGGER fail_asset BEFORE INSERT ON assets BEGIN SELECT RAISE(FAIL,'fixture asset commit failure'); END");
 await select(join(profile,'notes.md'));expect((await page.evaluate(id=>window.morpho.importFiles(id),projectId))[0]).toMatchObject({ok:false,error:expect.stringContaining('fixture asset commit failure')});db.exec('DROP TRIGGER fail_asset');
 expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
 await writeFile(join(project.path,image.path),fixture.markdown);expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://original/${projectId}/${image.id}`)).toBe(403);
 const outside=join(profile,'outside');await mkdir(outside);await writeFile(join(outside,'secret.md'),'secret');await symlink(outside,join(project.path,'escape'),'junction');
 expect((await page.evaluate(r=>window.morpho.asset(r),{type:'scan',projectId} as AssetRequest))).toMatchObject({ok:false});await rm(join(project.path,'escape'));
 await rm(join(project.path,file.path));expect((await request({type:'scan',projectId})).files!.find(f=>f.id===file.id)!.status).toBe('missing');
 }finally{db.close();}
 await writeFile(join(profile,'broken.pdf'),'%PDF-1.7\nbroken');await select(join(profile,'broken.pdf'));
 expect((await page.evaluate(id=>window.morpho.importFiles(id),projectId))[0]).toMatchObject({ok:false});
 const denied=await page.evaluate(r=>window.morpho.asset(r),{type:'import',projectId,path:'C:/Windows/win.ini'} as AssetRequest).catch(e=>String(e));expect(denied).toContain('Host-only');
 await select(join(profile,'notes.md')); await rm(join(project.path,'sources'),{recursive:true}); await writeFile(join(project.path,'sources'),'blocked publication target');
 expect((await page.evaluate(id=>window.morpho.importFiles(id),projectId))[0]).toMatchObject({ok:false});
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://original/${projectId}/${assets[1].id}`)).toBe(403);
 await page.getByRole('button',{name:'关闭项目',exact:true}).click();
 await expect(page.getByTestId('home-view')).toBeVisible();
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://original/${projectId}/${assets[1].id}`)).toBe(403);
 const evidence={image:[6000,4000],imageBytes:fixture.image.length,pdfBytes:fixture.pdf.length,pdfPages:3,scannedPage:3,host:info.project.name,projectId};
 await mkdir(info.outputDir,{recursive:true});await writeFile(info.outputPath('material-evidence.json'),JSON.stringify(evidence,null,2));
 await info.attach('material-evidence',{path:info.outputPath('material-evidence.json'),contentType:'application/json'});
 console.log('PM-03 material evidence',JSON.stringify(evidence));
 }finally{await app.close();await rm(profile,{recursive:true,force:true});}
});

test('PM-03 review: real internal aliases, partial imports and persistent save rescue feedback',async({},info)=>{
 test.skip(info.project.name==='dev','Uses an isolated built/packaged desktop');
 const profile=await mkdtemp(join(tmpdir(),'morpho-review-')),packaged=info.project.name==='packaged';
 const app=await electron.launch({...(packaged?{executablePath:join(process.cwd(),'dist/win-unpacked/Morpho.exe')}:{}),args:[...(packaged?[]:['.']),`--user-data-dir=${profile}`],env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}});
 try{
 const page=await app.firstWindow();await expect(page.getByRole('status')).toHaveAttribute('data-status','ready');
 const select=async(paths:string[])=>app.evaluate(({dialog},filePaths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths});},paths);
 await select([profile]);await createProject(page, 'Review', true);
 await expect(page.getByTestId('project-workbench')).toContainText('Review');
 const listed=await page.evaluate(()=>window.morpho.project({type:'list'}));if(!listed.ok)throw Error(listed.error.message);const p=listed.value.opened![0],projectId=p.id;
 await writeFile(join(p.path,'visible.md'),'# Ordinary before link');
 const scan=await page.evaluate(id=>window.morpho.asset({type:'scan',projectId:id}),projectId);if(!scan.ok)throw Error(scan.error);const staleId=scan.value.files![0].id;
 await page.getByRole('button',{name:'关闭项目',exact:true}).click();await expect(page.getByRole('button',{name:'关闭项目',exact:true})).toHaveCount(0);
 const {rename}=await import('node:fs/promises');await rename(join(p.path,'.morpho'),join(p.path,'store'));await symlink(join(p.path,'store'),join(p.path,'.morpho'),'junction');
 await rename(join(p.path,'store/project.sqlite'),join(p.path,'database.sqlite'));await symlink(join(p.path,'database.sqlite'),join(p.path,'store/project.sqlite'),'file');
 await mkdir(join(p.path,'store/cache'),{recursive:true});await writeFile(join(p.path,'store/cache/private.md'),'# Internal secret');
 await rm(join(p.path,'visible.md'));await symlink(join(p.path,'database.sqlite'),join(p.path,'visible.md'),'file');
 await page.getByRole('button',{name:'Review',exact:true}).click();await expect(page.getByRole('button',{name:'关闭项目',exact:true})).toBeVisible();
 await page.getByRole('button',{name:/^资料/}).click();
 await page.getByRole('tab',{name:/^文件/}).click();
 const safe=await page.evaluate(id=>window.morpho.asset({type:'scan',projectId:id}),projectId);expect(safe).toMatchObject({ok:true});if(safe.ok)expect(safe.value.files!.filter(f=>f.status!=='missing')).toEqual([]);
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://file-original/${projectId}/${staleId}`)).toBe(403);
 const db=new DatabaseSync(join(p.path,'database.sqlite'),{timeout:2000});
 try{
 // An already indexed ID from the reviewed schema must be checked again at read time.
 const internalId=randomUUID();db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL)').run(internalId,'store/cache/private.md','private.md','md',17,0,'available');
 expect(await page.evaluate(async u=>(await fetch(u)).status,`morpho-asset://file-original/${projectId}/${internalId}`)).toBe(403);
 const good=join(profile,'good.md'),bad=join(profile,'bad.jpg');await writeFile(good,'# Imported actual text');await writeFile(bad,'invalid image bytes');
 await select([good,bad]);await page.getByRole('button',{name:'导入资料',exact:true}).click();
 await expect(page.getByRole('list',{name:'导入结果'})).toContainText('导入成功：sources/good.md');await expect(page.getByRole('list',{name:'导入结果'})).toContainText('导入失败：');
 await page.getByRole('button',{name:'刷新文件',exact:true}).click();await expect(page.getByRole('list',{name:'导入结果'})).toContainText('导入失败：');
 const count=db.prepare('SELECT count(*) n FROM assets').get()!.n;
 db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON project_files BEGIN SELECT RAISE(FAIL,'real index save failure'); END");
 await select([good]);await page.getByRole('button',{name:'导入资料',exact:true}).click();
 await expect(page.getByTestId('save-failure')).toContainText('real index save failure');
 await expect(page.getByRole('list',{name:'导入结果'})).toContainText('文件已发布到 sources/good (1).md');
 expect(db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(count);expect(await readFile(join(p.path,'sources/good (1).md'),'utf8')).toBe('# Imported actual text');
 db.exec('DROP TRIGGER fail_index');await page.getByRole('button',{name:'刷新文件',exact:true}).click();await expect(page.getByTestId('save-failure')).toBeVisible();
 await select([profile]);await page.getByRole('button',{name:'抢救导出',exact:true}).click();await expect(page.getByTestId('project-message')).toContainText('已导出可抢救数据：');
 const exportPath=(await page.getByTestId('project-message').textContent())!.replace('已导出可抢救数据：','');
 expect(JSON.parse(await readFile(join(exportPath,'report.json'),'utf8')).saveFailures.join('\n')).toContain('sources/good (1).md');
 expect(await readFile(join(exportPath,'files/sources/good (1).md'),'utf8')).toBe('# Imported actual text');
 for(const internal of ['database.sqlite','visible.md','store/cache/private.md'])
   await expect(readFile(join(exportPath,'files',internal))).rejects.toMatchObject({code:'ENOENT'});
 // Unrelated scan failure must not affect a committed GUI import result.
 const outside=join(profile,'outside');await mkdir(outside);await symlink(outside,join(p.path,'escape'),'junction');
 await select([good]);await page.getByRole('button',{name:'导入资料',exact:true}).click();await expect(page.getByRole('list',{name:'导入结果'})).toContainText('导入成功：sources/good (2).md');
 await expect(page.getByTestId('save-failure')).toContainText('real index save failure');expect(db.prepare('SELECT count(*) n FROM assets').get()!.n).toBe(Number(count)+1);
 await page.screenshot({path:info.outputPath('review-import-feedback.png'),fullPage:true});
 }finally{db.close();}
 }finally{await app.close();await rm(profile,{recursive:true,force:true});}
});
