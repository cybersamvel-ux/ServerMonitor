import { termFont, termTheme, xtermTheme } from './themes';
import { XTERM_CSS, XTERM_FIT_JS, XTERM_JS } from './xterm-assets';

/**
 * The WebView page: xterm.js filling the view. Talks to the app with JSON messages:
 * page → app {t:'ready'|'size', cols, rows}, {t:'in', d} (typed input), {t:'raw', d} (sent as
 * is: pastes, swipes), {t:'mode', app, paste} (arrow keys and paste modes), {t:'copy', d};
 * app → page via window.sm* functions (smWrite takes base64 bytes).
 */
export function terminalPage(fontSize: number, themeId?: string, fontId?: string) {
  const theme = termTheme(themeId);
  const font = termFont(fontId);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>${XTERM_CSS}
html,body{margin:0;height:100%;background:${theme.background};overflow:hidden;-webkit-text-size-adjust:none}
body,.xterm-screen,.xterm-rows{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
#t{position:absolute;left:6px;right:2px;top:4px;bottom:2px}
.xterm .xterm-viewport{background:transparent!important}
</style></head><body><div id="t"></div>
<script>${XTERM_JS}</script>
<script>${XTERM_FIT_JS}</script>
<script>
(function(){
  var post=function(m){window.ReactNativeWebView.postMessage(JSON.stringify(m))};
  var term=new Terminal({fontSize:${fontSize},fontFamily:${JSON.stringify(font.css)},cursorBlink:true,
    scrollback:5000,allowTransparency:false,convertEol:false,
    theme:${JSON.stringify(xtermTheme(theme))}});
  var fit=new FitAddon.FitAddon();term.loadAddon(fit);
  term.open(document.getElementById('t'));
  var last='',st=null;
  // The view resizes every frame while the keyboard moves: tell the server once it settles.
  var report=function(){st=null;var k=term.cols+'x'+term.rows;if(k!==last){last=k;post({t:'size',cols:term.cols,rows:term.rows})}};
  var refit=function(){try{fit.fit()}catch(e){}if(st)clearTimeout(st);st=setTimeout(report,150)};
  // Replayed output may hold questions to the terminal (tmux and vim ask its type): they were
  // answered back then, and answering again would type the reply into the shell.
  var replay=0,raw=false;
  var input=function(d){if(!replay)post({t:raw?'raw':'in',d:d})};
  term.onData(input);
  term.onBinary(input);
  var bytes=function(b){var s=atob(b),u=new Uint8Array(s.length);for(var i=0;i<s.length;i++)u[i]=s.charCodeAt(i);return u};
  window.smWrite=function(b){term.write(bytes(b))};
  window.smReplay=function(b){replay++;term.write(bytes(b),function(){replay--;modes()})};
  // Programs switch arrow keys and paste to their own modes: the key bar has to follow.
  var mode='';
  var modes=function(){var m=term.modes,k=m.applicationCursorKeysMode+'|'+m.bracketedPasteMode;if(k!==mode){mode=k;post({t:'mode',app:m.applicationCursorKeysMode,paste:m.bracketedPasteMode})}};
  term.onWriteParsed(modes);
  window.smPaste=function(s){raw=true;try{term.paste(s)}finally{raw=false}};
  window.smFont=function(n){term.options.fontSize=n;refit()};
  window.smFontFamily=function(f){term.options.fontFamily=f;refit()};
  window.smTheme=function(t){term.options.theme=t;document.body.style.background=t.background;document.documentElement.style.background=t.background};
  // After the app hid the keyboard natively the textarea still counts as focused in JS, so a
  // plain focus() is a no-op: blur it first, then focus again.
  window.smFocus=function(){var t=term.textarea;if(t&&document.activeElement===t)t.blur();setTimeout(function(){term.focus()},0)};
  window.smBlur=function(){term.blur()};
  window.smReset=function(){term.reset();modes()};
  window.smCopy=function(){var t=term.getSelection();if(!t){var b=term.buffer.active,lines=[];for(var i=0;i<b.length;i++){var l=b.getLine(i);if(!l)continue;var n=b.getLine(i+1),s=l.translateToString(!(n&&n.isWrapped));if(l.isWrapped&&lines.length)lines[lines.length-1]+=s;else lines.push(s)}t=lines.join('\\n').replace(/\\s+$/,'')}post({t:'copy',d:t})};
  window.smBottom=function(){term.scrollToBottom();up()};
  // Up from the bottom: the app shows a «to the end» button.
  var wasUp=false;
  var up=function(){var b=term.buffer.active,u=b.viewportY<b.baseY;if(u!==wasUp){wasUp=u;post({t:'up',up:u})}};
  term.onScroll(up);
  term.onWriteParsed(up);

  // Touch scrolling with momentum. The normal screen scrolls its history. Full-screen programs
  // have none: those that follow the mouse (tmux, htop, mc) get wheel turns, the rest (less,
  // man, vim) arrow keys.
  var el=document.getElementById('t'),sy=null,acc=0,moved=false,vel=0,lastT=0,raf=0;
  var lineH=function(){return el.clientHeight/Math.max(1,term.rows)};
  var alt=function(){return term.buffer.active.type==='alternate'};
  var mouse=function(){return term.modes.mouseTrackingMode!=='none'&&term.modes.mouseTrackingMode!=='x10'};
  var turn=0,at={c:0,r:0};
  var wheel=function(lines){turn+=lines/4;var n=turn>0?Math.floor(turn):Math.ceil(turn);turn-=n;raw=true;try{for(var i=0;i<Math.min(Math.abs(n),10);i++)term._core.coreMouseService.triggerMouseEvent({col:at.c,row:at.r,x:0,y:0,button:4,action:n<0?0:1,ctrl:false,alt:false,shift:false})}finally{raw=false}};
  var by=function(lines){if(!lines)return;if(mouse())return wheel(lines);if(alt()){var k='\x1b'+(term.modes.applicationCursorKeysMode?'O':'[')+(lines<0?'A':'B'),s='';for(var i=0;i<Math.min(Math.abs(lines),40);i++)s+=k;post({t:'raw',d:s})}else{term.scrollLines(lines);up()}};
  var take=function(d){acc+=d/lineH();var n=acc>0?Math.floor(acc):Math.ceil(acc);acc-=n;by(n)};
  // Long press selects the word under the finger; dragging then extends the selection.
  // The app shows Copy when the finger lifts. A tap clears it.
  var lp=null,sel=false,sx=0,a0=null,a1=null;
  var cellAt=function(x,y){var s=el.querySelector('.xterm-screen').getBoundingClientRect();var c=Math.floor((x-s.left)/(s.width/term.cols)),r=Math.floor((y-s.top)/(s.height/term.rows));c=Math.max(0,Math.min(term.cols-1,c));r=Math.max(0,Math.min(term.rows-1,r));return{c:c,r:r+term.buffer.active.viewportY}};
  var before=function(p,q){return p.r<q.r||(p.r===q.r&&p.c<q.c)};
  var range=function(p,q){term.select(p.c,p.r,(q.r-p.r)*term.cols+(q.c-p.c)+1)};
  var word=function(p){var l=term.buffer.active.getLine(p.r),t=l?l.translateToString(false):'',w=function(ch){return!!ch&&!/\\s/.test(ch)};if(!w(t[p.c]))return[{c:p.c,r:p.r},{c:p.c,r:p.r}];var b=p.c,e=p.c;while(b>0&&w(t[b-1]))b--;while(e<term.cols-1&&w(t[e+1]))e++;return[{c:b,r:p.r},{c:e,r:p.r}]};
  var extend=function(q){if(before(q,a0))range(q,a1);else if(before(a1,q))range(a0,q);else range(a0,a1)};
  el.addEventListener('touchstart',function(e){cancelAnimationFrame(raf);clearTimeout(lp);if(e.touches.length!==1){sy=null;return}var t=e.touches[0];sy=t.clientY;sx=t.clientX;acc=0;turn=0;var c0=cellAt(sx,sy);at={c:c0.c,r:c0.r-term.buffer.active.viewportY};moved=false;vel=0;lastT=e.timeStamp;sel=false;
    lp=setTimeout(function(){if(moved||sy===null)return;sel=true;var w=word(cellAt(sx,sy));a0=w[0];a1=w[1];range(a0,a1);post({t:'haptic'})},450)},{capture:true,passive:true});
  el.addEventListener('touchmove',function(e){if(sy===null||e.touches.length!==1)return;var t=e.touches[0];
    if(sel){e.preventDefault();e.stopPropagation();extend(cellAt(t.clientX,t.clientY));return}
    var y=t.clientY,dy=sy-y;if(!moved&&Math.abs(dy)<8&&Math.abs(t.clientX-sx)<8)return;if(!moved){moved=true;clearTimeout(lp)}e.preventDefault();e.stopPropagation();sy=y;var dt=Math.max(1,e.timeStamp-lastT);lastT=e.timeStamp;vel=vel*0.4+(dy/dt)*0.6;take(dy)},{capture:true,passive:false});
  el.addEventListener('touchend',function(e){clearTimeout(lp);
    if(sel){e.preventDefault();e.stopPropagation();sel=false;sy=null;post({t:'sel',d:term.getSelection()});return}
    if(!moved){sy=null;if(term.hasSelection()){e.preventDefault();e.stopPropagation();term.clearSelection();post({t:'sel',d:''})}return}
    e.preventDefault();e.stopPropagation();sy=null;if(alt()&&!mouse())return;var v=vel*16;var step=function(){v*=0.94;if(Math.abs(v)<0.4)return;take(v);raf=requestAnimationFrame(step)};raf=requestAnimationFrame(step)},{capture:true,passive:false});
  el.addEventListener('touchcancel',function(){clearTimeout(lp);sel=false;sy=null},{capture:true,passive:true});
  window.smClearSel=function(){term.clearSelection()};
  window.smSelAll=function(){term.selectAll();post({t:'sel',d:term.getSelection()})};

  new ResizeObserver(refit).observe(document.getElementById('t'));
  refit();
  post({t:'ready',cols:term.cols,rows:term.rows});
})();
</script></body></html>`;
}
