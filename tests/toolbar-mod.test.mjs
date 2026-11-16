import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
const stub=new URL('./helpers/native-stubs.mjs',import.meta.url).href;
registerHooks({resolve(specifier,context,next){
  return ['herdr','gpui-kit','gpui-base'].includes(specifier)?{url:stub,shortCircuit:true}:next(specifier,context);
}});
const {default:SakwaToolbar}=await import('../mods/sakwa-toolbar/main.js');
const context={scope:'tab',machine:null,space:'s1',tab:'t1',label:'One'};
const sidebar=hidden=>({id:'root',type:'row',children:[{id:'work',content:{tab:'active'}},
  {id:'rail',type:'column',hidden,children:[{id:'notes',content:{mod:'sakwa'}}]}]});
function fixture(overrides={}) {
  const state={props:{},focus:{space:'s1',tab:'t1',pane:'p1'},commands:[],shared:new Map(),
    spaces:[{id:'s1',tabs:[{id:'t1'},{id:'detached'}]}],panes:[{pane:'p1',tab:'t1',terminal:'t7'}],
    layout:sidebar(true),...overrides};
  globalThis.nativeTest=state;
  return {state,view:new SakwaToolbar()};
}
function nodes(root) {return [root,...(root.nodes||[]).filter(n=>typeof n==='object'&&n).flatMap(nodes)];}
const button=view=>nodes(view.render()).find(n=>n.options.id==='sakwa-toolbar-open');
test('navigation helper copy matches the sakwa mod',()=>{
  const read=mod=>readFileSync(new URL(`../mods/${mod}/navigation.js`,import.meta.url),'utf8');
  assert.equal(read('sakwa-toolbar'),read('sakwa'));
});
test('button toggles a hidden sidebar and reflects visibility',()=>{
  const {state,view}=fixture();
  const hidden=button(view);assert.ok(hidden.nodes.includes('Sakwa'));
  hidden.handlers.on_click({},{});
  assert.ok(state.commands.some(([name,args])=>name==='layout.show'&&args.id==='rail'));
  state.layout=sidebar(false);state.commands.length=0;
  button(view).handlers.on_click({},{});
  assert.deepEqual(state.commands,[['layout.hide',{id:'rail'}]]);
});
test('click reads live state rather than the state seen at render time',()=>{
  const {state,view}=fixture();
  const rendered=button(view);
  // A detached note opens after the button rendered: the click must go to it.
  state.spaces[0].tabs.push({id:'notes'});state.panes.push({pane:'n1',tab:'notes',mod:'sakwa'});
  state.shared.set('sakwa.views.v1',{v1:{pane:'n1',tab:'notes',space:'s1',context,source:{space:'s1',tab:'t1',pane:'p1'},at:1}});
  rendered.handlers.on_click({},{});
  assert.deepEqual(state.commands,[['tab.select',{id:'notes'}],['pane.focus',{pane:'n1'}]]);
});
test('without a sidebar in the layout the click opens the mod',()=>{
  const {state,view}=fixture({layout:{id:'root',type:'row',children:[{id:'work',content:{tab:'active'}}]}});
  button(view).handlers.on_click({},{});
  assert.deepEqual(state.commands,[['mod.open',{name:'sakwa'}]]);
});
test('navigation errors become a native toast instead of escaping the click',()=>{
  const {state,view}=fixture();
  const rendered=button(view);
  state.layout={id:'root',type:'row',children:[{type:'column',hidden:true,children:[{content:{mod:'sakwa'}}]}]};
  rendered.handlers.on_click({},{});
  assert.equal(state.notifications?.length,1);assert.match(state.notifications[0].body,/unavailable/);
});
test('bar prop draws the tab-bar chrome; default draws none',()=>{
  let {view}=fixture();
  const plain=view.render();assert.equal(plain.options.border_b,undefined);
  ({view}=fixture({props:{bar:true}}));
  const bar=view.render();assert.equal(bar.options.border_b,1);assert.equal(bar.options.bg,'#888888');
});
