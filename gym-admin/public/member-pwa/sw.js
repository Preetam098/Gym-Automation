const prefix='gym-portal-static-';
const cacheName=prefix+(new URL(self.location.href).searchParams.get('v')||'1');
const offline='/member-pwa/offline.html';
const publicFiles=[offline,'/member-pwa/icon-192.png','/member-pwa/icon-512.png'];

self.addEventListener('install',event=>{
  event.waitUntil(caches.open(cacheName).then(cache=>cache.addAll(publicFiles)));
});
self.addEventListener('activate',event=>{
  event.waitUntil(Promise.all([
    caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith(prefix)&&key!==cacheName).map(key=>caches.delete(key)))),
    self.clients.claim(),
  ]));
});
self.addEventListener('message',event=>{if(event.data==='activate')self.skipWaiting();});
self.addEventListener('fetch',event=>{
  const request=event.request;
  const url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==self.location.origin)return;
  if(request.mode==='navigate' && /^\/member(?:\/|$)/.test(url.pathname)){
    event.respondWith(fetch(request,{cache:'no-store'}).catch(()=>caches.match(offline)));
    return;
  }
  const hashedAsset=/^\/assets\/[a-zA-Z0-9_-]+-[a-zA-Z0-9_-]{7,}\.(?:js|css|woff2)$/.test(url.pathname);
  if(url.search||!publicFiles.includes(url.pathname)&&!hashedAsset)return;
  event.respondWith(caches.open(cacheName).then(async cache=>{
    const saved=await cache.match(request);
    if(saved)return saved;
    const response=await fetch(request,{credentials:'omit'});
    if(response.ok && response.type==='basic' && (publicFiles.includes(url.pathname)||
      response.headers.get('cache-control')?.includes('immutable')))await cache.put(request,response.clone());
    return response;
  }));
});
