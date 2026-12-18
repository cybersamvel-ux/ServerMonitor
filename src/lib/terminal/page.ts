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
  new ResizeObserver(refit).observe(document.getElementById('t'));
  refit();
  post({t:'ready',cols:term.cols,rows:term.rows});
})();
</script></body></html>`;
}
