const {app}=require('electron'),http=require('http'),path=require('path'),os=require('os')
app.setPath('userData',path.join(os.tmpdir(),'look-check-'+process.pid));app.on('window-all-closed',()=>{})
setTimeout(()=>{console.log('watchdog');app.exit(2)},75000)
app.whenReady().then(async()=>{
 const {lookAt}=require(path.resolve(process.argv.at(-1)));let hits=0
 const B=http.createServer((q,r)=>{if(!/favicon/.test(q.url))hits++;r.setHeader('content-type','text/html');r.end('<title>B</title>SECRET-B')});await new Promise(r=>B.listen(0,'127.0.0.1',r))
 const b=`http://127.0.0.1:${B.address().port}/x`
 const H={plain:'HELLO-A',js:`HELLO-A<script>location.href=${JSON.stringify(b)}</script>`,jsreplace:`<script>location.replace(${JSON.stringify(b)})</script>`,late:`HELLO-A<script>setTimeout(()=>location=${JSON.stringify(b)},200)</script>`,
  meta:`<meta http-equiv=refresh content="0;url=${b}">`,form:`<form method=post action="${b}"></form><script>document.forms[0].submit()</script>`,frame:`HELLO-A<iframe src="${b}"></iframe>`,
  frametop:`HELLO-A<iframe srcdoc="<script>top.location='${b}'</script>"></iframe>`,click:`HELLO-A<a id=a href="${b}">x</a><script>a.click()</script>`,open:`HELLO-A<script>open('${b}')</script>`,blankself:`<script>open('${b}','_self')</script>`}
 const A=http.createServer((q,r)=>{const n=q.url.slice(1);r.setHeader('content-type','text/html');const go=(c,l)=>{r.writeHead(c,{location:l});r.end()}
  if(n==='download'){r.setHeader('content-type','application/zip');r.setHeader('content-disposition','attachment; filename=a.zip');return r.end('PK')}if(n==='empty'){r.writeHead(204);return r.end()}if(n==='same302')return go(302,'/plain');if(n==='r302')return go(302,b);if(n==='r307')return go(307,b);if(n==='hop')return go(302,'/r302');if(n==='refreshhdr'){r.setHeader('refresh','0;url='+b);return r.end('x')}
  r.end(H[n]??'')});await new Promise(r=>A.listen(0,'127.0.0.1',r))
 const site=`http://127.0.0.1:${A.address().port}`;let ok=0,n=0
 for(const c of ['plain','same302','frame','open','r302','r307','hop','refreshhdr','js','jsreplace','late','meta','form','frametop','click','blankself','download','empty']){
  hits=0;n++;const r=await lookAt({url:`${site}/${c}`,site,outDir:path.join(os.tmpdir(),'look-check'),settleMs:600});await new Promise(r=>setTimeout(r,150))
  const stay=['plain','same302','frame','open'].includes(c);const good=['download','empty'].includes(c)?/did not open/.test(r.error)&&require('electron').BrowserWindow.getAllWindows().length===0:stay?/HELLO-A/.test(r.text)&&!!r.screenshot&&(c==='frame'||!hits):r.redirect===b&&!r.text&&!r.screenshot&&!hits
  if(good)ok++;console.log(good?'ok  ':'FAIL',c,good?'':JSON.stringify(r).slice(0,200)+' hitsB='+hits)}
 console.log(`passed ${ok}/${n}`);app.exit(ok===n?0:1)})
