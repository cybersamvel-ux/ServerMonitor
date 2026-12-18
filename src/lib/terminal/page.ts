import { XTERM_CSS, XTERM_FIT_JS, XTERM_JS } from './xterm-assets';

export const TERM_BG = '#0d0f12';

/**
 * The WebView page: xterm.js filling the view. Talks to the app with JSON messages:
 * page → app {t:'ready'|'size', cols, rows}, {t:'in', d} (typed input), {t:'copy', d};
 * app → page via window.sm* functions (smWrite takes base64 bytes).
 */
export function terminalPage(fontSize: number) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>${XTERM_CSS}
html,body{margin:0;height:100%;background:${TERM_BG};overflow:hidden;-webkit-text-size-adjust:none}
#t{position:absolute;left:6px;right:2px;top:4px;bottom:2px}
.xterm .xterm-viewport{background:${TERM_BG}!important}
</style></head><body><div id="t"></div>
<script>${XTERM_JS}</script>
<script>${XTERM_FIT_JS}</script>
<script>
(function(){
  var post=function(m){window.ReactNativeWebView.postMessage(JSON.stringify(m))};
  var term=new Terminal({fontSize:${fontSize},fontFamily:'Menlo, "SF Mono", monospace',cursorBlink:true,
    scrollback:5000,allowTransparency:false,convertEol:false,
    theme:{background:'${TERM_BG}',foreground:'#e6e6e6',cursor:'#e6e6e6',selectionBackground:'#3a5a8a'}});
  var fit=new FitAddon.FitAddon();term.loadAddon(fit);
  term.open(document.getElementById('t'));
  var last='',st=null;
  // The view resizes every frame while the keyboard moves: tell the server once it settles.
  var report=function(){st=null;var k=term.cols+'x'+term.rows;if(k!==last){last=k;post({t:'size',cols:term.cols,rows:term.rows})}};
  var refit=function(){try{fit.fit()}catch(e){}if(st)clearTimeout(st);st=setTimeout(report,150)};
  term.onData(function(d){post({t:'in',d:d})});
  term.onBinary(function(d){post({t:'in',d:d})});
  window.smWrite=function(b){var s=atob(b),u=new Uint8Array(s.length);for(var i=0;i<s.length;i++)u[i]=s.charCodeAt(i);term.write(u)};
  window.smFont=function(n){term.options.fontSize=n;refit()};
  window.smFocus=function(){term.focus()};
  window.smBlur=function(){term.blur()};
  window.smReset=function(){term.reset()};
  window.smCopy=function(){var t=term.getSelection();if(!t){var b=term.buffer.active,lines=[];for(var i=0;i<b.length;i++){var l=b.getLine(i);if(l)lines.push(l.translateToString(true))}t=lines.join('\\n').replace(/\\s+$/,'')}post({t:'copy',d:t})};
  window.smBottom=function(){term.scrollToBottom()};
  // Up from the bottom: the app shows a «to the end» button.
  var wasUp=false;
  term.onScroll(function(){var b=term.buffer.active,up=b.viewportY<b.baseY;if(up!==wasUp){wasUp=up;post({t:'up',up:up})}});
  term.onWriteParsed(function(){var b=term.buffer.active,up=b.viewportY<b.baseY;if(up!==wasUp){wasUp=up;post({t:'up',up:up})}});

  // Touch scrolling with momentum. The normal screen scrolls its history; full-screen
  // programs (vim, less, htop, man) have none, so a swipe sends arrow keys to them.
  var el=document.getElementById('t'),sy=null,acc=0,moved=false,vel=0,lastT=0,raf=0;
  var lineH=function(){return el.clientHeight/Math.max(1,term.rows)};
  var alt=function(){return term.buffer.active.type==='alternate'};
  var by=function(lines){if(!lines)return;if(alt()){var k=lines<0?'\x1b[A':'\x1b[B',s='';for(var i=0;i<Math.min(Math.abs(lines),40);i++)s+=k;post({t:'in',d:s})}else term.scrollLines(lines)};
  var take=function(d){acc+=d/lineH();var n=acc>0?Math.floor(acc):Math.ceil(acc);acc-=n;by(n)};
  el.addEventListener('touchstart',function(e){cancelAnimationFrame(raf);if(e.touches.length!==1){sy=null;return}sy=e.touches[0].clientY;acc=0;moved=false;vel=0;lastT=e.timeStamp},{capture:true,passive:true});
  el.addEventListener('touchmove',function(e){if(sy===null||e.touches.length!==1)return;var y=e.touches[0].clientY,dy=sy-y;if(!moved&&Math.abs(dy)<8)return;moved=true;e.preventDefault();e.stopPropagation();sy=y;var dt=Math.max(1,e.timeStamp-lastT);lastT=e.timeStamp;vel=vel*0.4+(dy/dt)*0.6;take(dy)},{capture:true,passive:false});
  el.addEventListener('touchend',function(e){if(!moved){sy=null;return}e.preventDefault();e.stopPropagation();sy=null;if(alt())return;var v=vel*16;var step=function(){v*=0.94;if(Math.abs(v)<0.4)return;take(v);raf=requestAnimationFrame(step)};raf=requestAnimationFrame(step)},{capture:true,passive:false});

  new ResizeObserver(refit).observe(document.getElementById('t'));
  refit();
  post({t:'ready',cols:term.cols,rows:term.rows});
})();
</script></body></html>`;
}
