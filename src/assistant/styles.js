/**
 * CSS of the Claude panel. It lives in the panel's own Shadow DOM next to widgetCss, with the same theme variables
 * (--kc-*), and follows the same rules: hairlines, 2px corners, no gradients, the accent only for marks.
 */
export const panelCss = `
:host { display: block; height: 100%; }
.kw-assistant { position: relative; display: flex; flex-direction: column; height: 100%; border-left: 1px solid var(--kc-border); min-width: 0; }
/* The edge towards the chart is dragged to resize the panel: it lies inside the panel, which is all the page lets it have. */
.kw-assistant > .grip.left { left: -1px; width: 7px; }
.kw-assistant > .grip.left::after { left: 0; }

/* Folded: a rail with one button. */
.kw-assistant.folded { width: 40px; align-items: center; padding-top: 10px; gap: 6px; }
.kw-assistant.folded > :not(.rail) { display: none; }
.kw-assistant:not(.folded) > .rail { display: none; }
.rail { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.rail .btn { width: 30px; height: 30px; }
.rail .name { writing-mode: vertical-rl; font-size: 11px; letter-spacing: .12em; color: var(--kc-muted); cursor: pointer; }
.rail .kbd { font: 10px/1 var(--kc-mono); color: var(--kc-faint); writing-mode: vertical-rl; }

.head {
  flex: none; height: 56px; display: flex; align-items: center; gap: 4px;
  padding: 0 8px 0 16px; border-bottom: 1px solid var(--kc-border);
}
.head .title { font-size: 15px; font-weight: 700; letter-spacing: .02em; margin-right: 6px; }
.head .mark { width: 7px; height: 7px; background: var(--kc-accent); margin-right: 8px; flex: none; }
.head .mark.busy { animation: blink 1s steps(2, start) infinite; }
@keyframes blink { to { opacity: .15; } }
.head .plan { font-size: 12px; color: var(--kc-muted); gap: 4px; padding: 0 8px; }

.log { flex: 1; overflow-y: auto; padding: 14px 16px 8px; display: flex; flex-direction: column; gap: 12px; scroll-behavior: smooth; }
.log::-webkit-scrollbar { width: 8px; }
.log::-webkit-scrollbar-thumb { background: var(--kc-border); }

.msg { max-width: 100%; overflow-wrap: anywhere; }
.msg.user {
  align-self: flex-end; max-width: 88%;
  padding: 7px 11px; background: var(--kc-surface); border-radius: 2px; white-space: pre-wrap;
}
.msg.claude { line-height: 1.65; }
.msg.claude p { margin: 0 0 .55em; }
.msg.claude p:last-child { margin-bottom: 0; }
.msg.claude ul, .msg.claude ol { margin: .2em 0 .55em; padding-left: 1.3em; }
.msg.claude li { margin: .1em 0; }
.msg.claude code { font: 12px var(--kc-mono); background: var(--kc-surface); padding: 1px 4px; border-radius: 2px; }
.msg.claude strong { font-weight: 650; }
.msg.claude h4 { font-size: 13px; margin: .6em 0 .3em; }
.msg.claude table { border-collapse: collapse; font: 12px var(--kc-mono); margin: .3em 0 .6em; }
.msg.claude th, .msg.claude td { border-bottom: 1px solid var(--kc-border); padding: 2px 8px 2px 0; text-align: left; }
.msg.claude .cursor { display: inline-block; width: 7px; height: 13px; vertical-align: -2px; background: var(--kc-text); opacity: .5; animation: blink 1s steps(2, start) infinite; }
.msg.error { color: var(--kc-down); font-size: 12px; white-space: pre-wrap; }
.msg.notice { color: var(--kc-faint); font-size: 11.5px; text-align: center; }

.tools { display: flex; flex-direction: column; gap: 1px; margin: -4px 0; }
.tool {
  display: flex; align-items: center; gap: 7px; min-height: 22px;
  font-size: 12px; color: var(--kc-muted);
}
.tool svg { width: 13px; height: 13px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.tool .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool.run .dot { width: 6px; height: 6px; margin: 0 3.5px; background: var(--kc-accent); animation: blink .8s steps(2, start) infinite; flex: none; }
.tool.ok svg { color: var(--kc-text); }
.tool.fail { color: var(--kc-down); }
.tool.read { color: var(--kc-faint); }
.tool.read.ok svg { color: var(--kc-faint); }
.tools img { display: block; height: 56px; max-width: calc(100% - 20px); object-fit: contain; object-position: left; border: 1px solid var(--kc-border); border-radius: 2px; margin: 3px 0 3px 20px; }
.tool details { min-width: 0; }

.empty { margin: auto 0; padding: 8px 0 16px; color: var(--kc-muted); }
.empty h3 { margin: 0 0 6px; font-size: 15px; color: var(--kc-text); }
.empty p { margin: 0 0 14px; font-size: 12.5px; }
.chips { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.chip {
  border: 1px solid var(--kc-border); border-radius: 2px; background: none; cursor: pointer;
  padding: 5px 10px; font-size: 12.5px; text-align: left; color: var(--kc-text);
  /* A long suggestion wraps inside its border instead of spilling out of it. */
  max-width: 100%; height: auto; line-height: 1.35; white-space: normal;
}
.chip:hover { border-color: var(--kc-text); }
.setup { font-size: 12.5px; color: var(--kc-muted); }
.setup code { font: 12px var(--kc-mono); color: var(--kc-text); }
.setup li { margin: 4px 0; }

.foot { flex: none; border-top: 1px solid var(--kc-border); padding: 8px 10px 10px; }
.meta { display: flex; gap: 8px; align-items: center; min-height: 16px; padding: 0 4px 6px; font: 11px/1.3 var(--kc-mono); color: var(--kc-faint); }
.meta .grow { flex: 1; }
.form { display: flex; align-items: flex-end; gap: 6px; border: 1px solid var(--kc-border); border-radius: 2px; padding: 4px 4px 4px 10px; }
.form:focus-within { border-color: var(--kc-text); }
.form textarea {
  flex: 1; min-width: 0; resize: none; border: 0; outline: none; background: none; color: inherit;
  font: 13px/1.5 var(--kc-font); padding: 4px 0; max-height: 160px; field-sizing: content; min-height: 1.5em;
}
.form textarea::placeholder { color: var(--kc-faint); }
.form .btn { flex: none; width: 30px; height: 30px; padding: 0; }
.form .send { background: var(--kc-text); color: var(--kc-bg); }
.form .send:hover { background: var(--kc-text); opacity: .85; }
.form .send:disabled { background: var(--kc-border); color: var(--kc-bg); opacity: 1; }
.form .stop { background: var(--kc-accent); color: var(--kc-bg); }
`;
