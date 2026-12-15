const test = require('node:test');
const assert = require('node:assert/strict');
const {JSDOM} = require('jsdom');
const fs = require('node:fs');

function setup(t) {
  const keys = ['camera_left','camera_high','camera_right'];
  const {window:w} = new JSDOM(keys.map(key=>`<img data-camera="${key}">`).join(''),
    {url:'http://localhost:8015', runScripts:'outside-only'});
  t.after(()=>w.close());
  const drawn = [], sockets = [], requests = [], paints = [];
  let now = 0;
  w.performance.now = () => now;
  w.WebSocket = class {
    constructor(url) { sockets.push(this); assert.equal(url.pathname,'/api/console/cameras/live'); }
    send(msg) { requests.push(msg); }
    close() { this.closed = true; }
  };
  w.createImageBitmap = async blob => ({width:544, height:408, size:blob.size, close(){}});
  w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage(frame) { drawn.push(frame.size); },
    clearRect() { drawn.push(0); }
  });
  w.requestAnimationFrame = cb => paints.push(cb);
  w.eval(fs.readFileSync(require.resolve('../segmented_frontend/camera_live.js'),'utf8'));
  const live=w.CobotCameraLive, images=[...w.document.images];
  let fallenBack = false;
  const start = () => live.sync(images,()=>{fallenBack=true;});
  assert.ok(start());
  const socket=sockets[0];
  socket.onopen();
  return {socket, drawn, live, requests, start, sockets, images, expired:()=>{now+=350;},
    fallback:()=>fallenBack, paint:async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      paints.splice(0).forEach(cb=>cb());
    }};
}

function packet(sizes) {
  const data=new ArrayBuffer(36+sizes.reduce((a,b)=>a+b));
  const view=new DataView(data);
  sizes.forEach((size,i)=>{view.setUint32(i*12,size);view.setFloat64(i*12+4,1+i*.01);});
  return {data};
}

test('one grouped paint, bounded requests, newest wins and missing stream clears',async t=>{
  const f=setup(t);
  f.start();
  assert.equal(f.sockets.length,1);
  const first=f.socket.onmessage(packet([1,2,3]));
  const second=f.socket.onmessage(packet([4,5,6]));
  assert.deepEqual(f.requests,['next','next']);
  await f.paint();
  await Promise.all([first,second]);
  assert.deepEqual(f.drawn,[5,4,6]);
  assert.equal(f.live.skew(),20);
  const partial=f.socket.onmessage(packet([1,2,0]));
  await f.paint();
  await partial;
  assert.deepEqual(f.drawn.slice(-3),[2,1,0]);
  assert.equal(f.live.skew(),null);
  f.live.sync([]);
  assert.ok(f.socket.closed);
  assert.ok(f.images.every(image=>!image.style.display));
});

test('discard delayed packets and restore old transport on failure',async t=>{
  const f=setup(t);
  f.expired();
  await f.socket.onmessage(packet([1,2,3]));
  assert.equal(f.drawn.length,0);
  assert.equal(f.requests.length,3);
  f.socket.onerror();
  assert.ok(f.fallback());
  assert.equal(f.start(),false);
  f.live.reset();
  assert.equal(f.start(),true);
  f.live.reset();
});
