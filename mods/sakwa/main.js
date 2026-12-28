import { View } from 'gpui-kit';
import { h_flex, v_flex, EditorState, Editor, InputState, Input } from 'gpui-base';
import { spaces, machines, agents, terminals, focused, panes, theme, props, layout, run,
  hc, shared, setShared, nextCommand, notify } from 'herdr';
import { contextFor, contextKey, contextStatus, validContext, recipients } from './context.js';
import { createJournal, revisionId } from './journal.js';
import { createDraftBook } from './drafts.js';
import { createRecovery } from './recovery.js';
import { fileAdapter } from './persistence.js';
import { openNote, sendNote } from './presentation.js';
import { returnNoteToSidebar } from './navigation.js';
import { text, button, popover, row } from './ui.js';

const SCOPES=['tab','space','global'];
// Healthy writes take milliseconds. A younger draft belongs to a copy that is still
// saving it; recovering it here would write a second version of the same edit.
const ORPHAN_AGE=5000;

export default class Sakwa extends View {
  init(initial,cx) {
    initial={...initial,...props()};
    this.contextProps=initial;this.viewId=revisionId();this.openedAt=Date.now();
    this.seenNotices=new Set();
    this.framed=initial?.role==='sidebar'||initial?.role!=='pane'&&!initial?.pane&&!initial?.overlay;
    this.pinned=validContext(initial?.context)?initial.context:null;
    this.scope=this.pinned?.scope||'tab';this.shown=new Map();this.loaded=false;this.busy=false;this.panel=null;
    this.journal=createJournal(fileAdapter());
    this.recovery=createRecovery(()=>shared('sakwa.recovery.v1'),value=>setShared('sakwa.recovery.v1',value),revisionId(),id=>this.journal.has(id));
    this.slots=SCOPES.map(scope=>this.createSlot(scope));
    this.query=InputState.new({placeholder:'Find a note…'});
    this.query.on('change',(_e,cx)=>cx.notify());
    try { this.book=createDraftBook(this.journal,localStorage,records=>this.recovery.save(records)); }
    catch(e) { this.fatal=e.message;this.notice(e.message,'error',true); }
    this.refresh(cx);
    // File refresh is for other windows; Herdr live focus/agent data needs no polling.
    cx.timer.every(10000,cx=>this.refresh(cx));
    cx.timer.every(3000,cx=>{if(this.book?.pending().length)this.save(cx);});
    cx.spawn(async cx=>{
      for (;;) {
        const command=await nextCommand(),name=typeof command==='string'?command:command.name;
        if(name==='focus')this.focusEditor();
        if(SCOPES.includes(name))this.selectScope(name,cx);
        if(name==='all'){this.panel='all';cx.notify();}
        if(name==='sidebar'&&!this.framed&&focused()?.pane===this.paneId)this.returnSidebar(cx);
      }
    });
  }

  // One editor per scope. Each keeps its own note, version and unsaved state.
  createSlot(scope) {
    const t=theme(),slot={scope,current:null,baseIds:[],heads:[],shownHead:null,displayedText:'',editing:false,setting:false};
    slot.editor=EditorState.new({language:'markdown',soft_wrap:true,line_numbers:false,folding:false,font_size:13,
      syntax:{keyword:t.ansi5,string:t.ansi2,comment:t.dim,function:t.ansi4,type:t.ansi3,
        number:t.ansi1,constant:t.ansi6,operator:t.muted,punctuation:t.accent}});
    slot.editor.on('focus',()=>{slot.editing=true;this.scope=scope;});
    slot.editor.on('blur',()=>{slot.editing=false;});
    slot.editor.on('change',(_e,cx)=>{
      if (slot.setting || !slot.current || !this.book || !this.loaded) return;
      const value=slot.editor.value(),pending=this.book.get(contextKey(slot.current));
      if (value === (pending?.text ?? slot.displayedText)) return;
      const record=this.book.edit(slot.current,value,slot.baseIds);
      slot.baseIds=[record.id];slot.displayedText=value;
      this.save(cx);cx.notify();
    });
    return slot;
  }
  // The note last typed in or selected; a pinned view has only that one.
  get active() { return this.slots.find(s=>s.scope===this.scope); }
  get current() { return this.active.current; }
  get editor() { return this.active.editor; }
  visible() { return this.pinned?this.slots.filter(s=>s.scope===this.pinned.scope):this.slots; }

  desired(slot) {
    if(this.pinned)return slot.scope===this.pinned.scope?this.pinned:null;
    const {source}=this.contextProps;
    if(this.framed||!source)return contextFor(slot.scope,focused(),spaces());
    // An opened view stays on the tab it came from, even after that tab closes.
    return contextFor(slot.scope,source,spaces())||slot.current;
  }
  note(key) { return this.journal.notes().find(n=>n.key===key); }
  setText(slot,value) {
    slot.setting=true;
    try { if(slot.editor.value()!==value)slot.editor.set_value(value);slot.displayedText=value; }
    finally { slot.setting=false; }
  }
  sync() {
    const selection=shared('sakwa.sidebar.selection.v1'),focus=focused();
    if(this.framed&&selection?.token!==this.sidebarToken&&selection?.space===focus?.space&&selection?.tab===focus?.tab&&validContext(selection.context)){
      this.sidebarToken=selection.token;this.scope=selection.context.scope;
      const natural=contextFor(this.scope,focus,spaces());
      this.pinned=natural&&contextKey(natural)===contextKey(selection.context)?null:selection.context;
    }
    for(const slot of this.slots)this.syncSlot(slot);
    this.publishView();
    this.reportWarnings();
  }
  syncSlot(slot) {
    const next=this.desired(slot);
    if(!next){slot.current=null;slot.heads=[];slot.shownHead=null;slot.baseIds=[];this.setText(slot,'');return;}
    const key=contextKey(next),changed=!slot.current || contextKey(slot.current)!==key;
    const note=this.note(key),draft=this.book?.get(key);
    // Edits continue only the version on screen; the others stay until one is kept.
    slot.heads=note?.heads||[];
    const from=changed?this.shown.get(key):slot.baseIds[0];
    const head=draft?slot.heads.find(h=>draft.parents.includes(h.id)):this.version(slot.heads,from);
    const ids=draft?[draft.id]:head?[head.id]:[];
    if(changed || !slot.editing && ids[0]!==slot.baseIds[0]) {
      this.setText(slot,draft?.text ?? head?.text ?? '');slot.baseIds=ids;
    }
    if(head||changed)slot.shownHead=head?.id??null;
    this.shown.set(key,slot.baseIds[0]);
    slot.current=next;
  }
  // The version that continues `from`, else the newest.
  version(heads,from) {
    if(heads.length<2||!from)return heads[0];
    return heads.find(h=>h.id===from)||heads.find(h=>this.journal.descends(h.id,from))||heads[0];
  }
  showVersion(slot,key,id,cx) {
    this.work(cx,async()=>{
      await this.book.flush();
      if(!slot.current||contextKey(slot.current)!==key||this.book.get(key))return;
      const head=this.note(key)?.heads.find(h=>h.id===id);if(!head)return;
      this.setText(slot,head.text);slot.baseIds=[id];this.sync();
    });
  }
  keepVersion(slot,key,ids,cx) {
    if(!this.book||!slot.current||contextKey(slot.current)!==key)return;
    // Only versions that were on screen are resolved; one arriving later stays.
    const value=slot.editor.value();
    const record=this.book.edit(slot.current,value,[...new Set([...ids,...slot.baseIds])],{resolve:true});
    slot.baseIds=[record.id];slot.displayedText=value;
    this.save(cx);cx.notify();
  }
  notice(body,level='error',deduplicate=false) {
    const key=`${level}:${body}`;
    if(deduplicate&&this.seenNotices.has(key))return;
    if(deduplicate)this.seenNotices.add(key);
    notify({title:'Sakwa',body,level});
  }
  reportWarnings() {
    for(const warning of [this.sharedRecoveryError,this.book?.recoveryError].filter(Boolean))this.notice(warning,'warning',true);
    if(this.journal.errors.length)this.notice(`${this.journal.errors.length} unreadable recovery files preserved in data/sakwa/revisions.`,'warning',true);
    for(const {current,heads} of this.slots)if(heads.length>1)this.notice(`${current.label} has ${heads.length} versions. Open the note to choose which to keep.`,'warning',true);
  }
  publishView() {
    if(this.framed||!this.current||this.contextProps.overlay)return;
    const allPanes=panes();
    const stored=this.paneId||this.contextProps.pane||localStorage.getItem('sakwa.native-pane.v1');
    let pane=allPanes.find(p=>p.pane===stored&&p.mod==='sakwa');
    if(!pane){
      const {opening,source}=this.contextProps;
      const candidates=allPanes.filter(p=>p.mod==='sakwa'&&
        (opening?!opening.panes.includes(p.pane)&&(opening.place==='tab'?!opening.tabs.includes(p.tab):p.tab===source?.tab):
          spaces().some(s=>s.id===(source?.space||focused()?.space)&&s.tabs.some(t=>t.id===p.tab))));
      if(candidates.length===1)pane=candidates[0];
    }
    if(!pane)return;
    this.paneId=pane.pane;
    if(stored!==pane.pane){try{localStorage.setItem('sakwa.native-pane.v1',pane.pane);}catch{/* Identity can be rediscovered; drafts remain independent. */}}
    const space=spaces().find(s=>s.tabs.some(t=>t.id===pane.tab));if(!space)return;
    const source=this.contextProps.source||{space:space.id,tab:this.current.tab||space.tabs.find(t=>panes().some(p=>p.tab===t.id&&p.terminal))?.id};
    const record={pane:pane.pane,tab:pane.tab,space:space.id,context:{...this.current},source,at:this.openedAt};
    const previous=shared('sakwa.views.v1')||{};
    if(JSON.stringify(previous[this.viewId])===JSON.stringify(record))return;
    const registry=Object.fromEntries(Object.entries(previous).filter(([id,r])=>id!==this.viewId&&r?.pane!==pane.pane&&panes().some(p=>p.pane===r?.pane&&p.mod==='sakwa')));
    setShared('sakwa.views.v1',{...registry,[this.viewId]:record});
  }
  returnSidebar(cx) {
    if(this.moving||this.framed||!this.current)return;
    this.moving=true;this.publishView();
    const record=shared('sakwa.views.v1')?.[this.viewId];
    this.work(cx,async()=>{
      try {
        if(!record)throw Error('This note view is still opening; try again');
        await this.book.flush();
        returnNoteToSidebar(run,{focus:focused(),spaces:spaces(),panes:panes(),layout:layout()},record,setShared);
      } finally {this.moving=false;}
    });
  }
  selectScope(scope,cx) {
    this.pinned=null;this.scope=scope;this.panel=null;this.message=null;this.sync();
    this.focusEditor();cx.notify();
  }
  focusEditor() {
    // Herdr 0.1.12 EditorState exposes neither method. Keep compatibility if
    // later runtimes add them; today the user clicks the note to resume typing.
    const end=this.editor.value().length;
    this.editor.set_selected_range?.({start:end,end});this.editor.focus?.();
  }
  work(cx,action,{automatic=false}={}) {
    cx.spawn(async cx=>{
      try { await action(); }
      catch(e) { this.message=e.message;this.notice(e.message,'error',automatic); }
      cx.notify();
    });
  }
  save(cx) {
    if(!this.book || this.saving)return;
    this.saving=true;
    this.work(cx,async()=>{
      try {
        const previousError=this.book.error;await this.book.flush();
        if(previousError)this.seenNotices.delete(`error:${previousError}`);
        setShared('sakwa.changed.v1',revisionId());
      }
      finally { this.saving=false;this.sync(); }
    },{automatic:true});
  }
  refresh(cx) {
    if(this.refreshing)return;
    this.refreshing=true;
    this.work(cx,async()=>{
      try {
        const previousError=this.loadError;await this.journal.load();this.loaded=true;
        if(this.book) {
          try { this.book.recover(this.recovery.load().filter(r=>Date.now()-r.at>=ORPHAN_AGE));this.sharedRecoveryError=null; }
          catch(e) { this.sharedRecoveryError=e.message; }
        }
        if(this.book?.pending().length)await this.book.flush();
        this.loadError=null;
        if(previousError)this.seenNotices.delete(`error:${previousError}`);
        this.sync();this.generation=shared('sakwa.changed.v1');
      } catch(e) { this.loadError=e.message;throw e; }
      finally { this.refreshing=false; }
    },{automatic:true});
  }
  chooseNote(note,cx) {
    const natural=this.framed?contextFor(note.context.scope,focused(),spaces()):null;
    this.pinned=natural&&contextKey(natural)===contextKey(note.context)?null:note.context;
    this.scope=note.context.scope;this.panel=null;this.message=null;this.sync();cx.notify();
  }
  allNotes() {
    const byKey=new Map(this.journal.notes().map(n=>[n.key,n]));
    for(const draft of this.book?.pending()||[])byKey.set(draft.key,{...draft,heads:[]});
    return [...byKey.values()].sort((a,b)=>b.at-a.at);
  }
  open(place,cx) {
    try { openNote(run,place,this.pinned,focused(),panes(),this.framed?layout():null);this.panel=null; }
    catch(e) { this.message=e.message;this.notice(e.message); }
    cx.notify();
  }
  send(slot,address,cx) {
    if(this.busy || !slot.current)return;
    const context={...slot.current},value=slot.editor.value();
    this.busy=true;this.panel=null;this.message=null;
    this.work(cx,async()=>{
      try {
        // Persist before dispatch. Sending never clears or mutates the note.
        await this.book.flush();
        await sendNote(context,value,address,agents(),terminals(),hc);
        this.message=`Sent to ${address}`;
        this.notice(this.message,'success');
      } finally { this.busy=false; }
    });
  }
  sendClick(slot,cx) {
    const candidates=recipients(slot.current,agents(),terminals());
    if(candidates.length===1)this.send(slot,candidates[0].address,cx);
    else {this.panel=`recipients-${slot.scope}`;cx.notify();}
  }
  async close() {
    // Start a fresh flush here; Herdr gives cleanup at most 250 ms.
    if(this.book){try{await this.book.flush();await localStorage.flush();}catch{/* Drafts remain for retry. */}}
    const registry=shared('sakwa.views.v1');if(registry?.[this.viewId]){
      const next={...registry};delete next[this.viewId];setShared('sakwa.views.v1',next);
    }
  }

  archive(cx) {
    const t=theme(),q=this.query.value().toLowerCase();
    const notes=this.allNotes().filter(n=>`${n.context.label}\n${n.text}`.toLowerCase().includes(q));
    return v_flex().size_full().min_h(0).gap(8)
      .child(row().child(text('All notes').font_semibold()).child(button('back','Back',(_e,cx)=>{this.panel=null;cx.notify();})))
      .child(Input.new(this.query).h(32).px(8).border_1().rounded(6).border_color(t.border).bg(t.background))
      .child(text('Closed contexts stay here. Nothing is deleted automatically.',true))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().gap(6)
        .when(!notes.length,e=>e.child(text('No saved notes yet.',true)))
        .children(notes.map(n=>v_flex().p(8).gap(4).rounded(6).bg(t.chrome)
          .child(button(`note-${n.id}`,`${n.context.scope.toUpperCase()} · ${n.context.label}`,(_e,cx)=>this.chooseNote(n,cx)))
          .child(text(`${contextStatus(n.context,spaces(),machines())} · ${n.context.machine||'this computer'} · ${new Date(n.at).toLocaleString()}${n.heads.length>1?` · ${n.heads.length} versions`:''}`,true))
          .child(text(n.text.replace(/\n/g,' ').slice(0,120)||'(empty note)',true).truncate()))));
  }
  versions(slot,key) {
    const t=theme(),ids=slot.heads.map(h=>h.id);
    return v_flex().id(`note-versions-${slot.scope}`).flex_none().p(8).gap(6).rounded(6).border_1().border_color(t.border).bg(t.chrome)
      .child(text(`This note has ${ids.length} versions. Choose one to keep.`))
      .child(row().children(slot.heads.map((h,i)=>button(`version-${h.id}`,`${i+1} · ${new Date(h.at).toLocaleString()}`,
        (_e,cx)=>this.showVersion(slot,key,h.id,cx),{active:h.id===slot.shownHead,tooltip:h.text.replace(/\n/g,' ').slice(0,120)||'(empty note)'}))))
      .child(row().child(button(`keep-version-${slot.scope}`,'Keep the version shown',(_e,cx)=>this.keepVersion(slot,key,ids,cx))));
  }
  tile(slot) {
    const t=theme(),{scope,current}=slot,desired=this.desired(slot);
    const ready=this.loaded && !this.fatal && Boolean(current) && Boolean(desired) && contextKey(desired)===contextKey(current);
    const candidates=recipients(current,agents(),terminals());
    const labels=(this.width||0)>=460,sendPanel=`recipients-${scope}`;
    return v_flex().id(`note-${scope}`).flex_1().min_h(0).min_w(0).gap(4)
      .child(h_flex().id(`note-tools-${scope}`).flex_none().min_w(0).gap(4).items_center()
        .child(text(scope[0].toUpperCase()+scope.slice(1)).font_semibold().flex_none())
        .child(text(scope==='global'?'':current?.label||'',true).flex_1().min_w(0).truncate())
        .child(popover(`send-${scope}`,'Send to agent',this.panel===sendPanel,(open,cx)=>{
          if(open)this.sendClick(slot,cx);else if(this.panel===sendPanel){this.panel=null;cx.notify();}
        },()=>v_flex().gap(4).when(!candidates.length,e=>e.child(text('No live agents in this note context.',true)))
          .children(candidates.map(a=>button(`send-${scope}-${a.address}`,`${a.name} · ${a.address}`,(_e,cx)=>this.send(slot,a.address,cx),{disabled:this.busy}))),
        {disabled:!ready||this.busy||!slot.editor.value().trim(),icon:'send',iconOnly:!labels,plain:true,tooltip:candidates.length?'Send the full note to an agent':'No live agents in this note context'})))
      .when(ready&&slot.heads.length>1,e=>e.child(this.versions(slot,contextKey(current))))
      .child(v_flex().id(`note-editor-${scope}`).flex_1().min_h(0).min_w(0)
        .when(ready,e=>e.child(Editor.new(slot.editor).size_full().min_h(0).min_w(0)
          .px(2).py(4).rounded(8).border_1().border_color(t.border).bg(t.background).text_color(t.foreground).text_size(13))));
  }
  render(cx) {
    // Schedule retained input changes outside render, as required by GPUI.
    const key=context=>context?contextKey(context):null;
    const selection=shared('sakwa.sidebar.selection.v1'),focus=focused();
    const returned=this.framed&&selection?.token!==this.sidebarToken&&selection?.space===focus?.space&&selection?.tab===focus?.tab;
    if(this.loaded && (this.slots.some(s=>key(this.desired(s))!==key(s.current)) ||
      returned||this.generation!==shared('sakwa.changed.v1')) && !this.scheduled) {
      this.scheduled=true;
      cx.spawn(async cx=>{
        this.scheduled=false;
        if(this.generation!==shared('sakwa.changed.v1'))this.refresh(cx);
        this.sync();cx.notify();
      });
    }
    const t=theme();
    const tools=row().id('scope-tools')
      .when(Boolean(this.pinned),e=>e.child(button('show-current','Show current notes',(_e,cx)=>this.selectScope(this.scope,cx))))
      .child(button('all-notes','All notes',(_e,cx)=>{this.panel='all';cx.notify();},{icon:'archive',iconOnly:(this.width||0)<460}))
      .when(this.framed,e=>e.child(popover('open-note','Open',this.panel==='open',(open,cx)=>{this.panel=open?'open':null;cx.notify();},()=>
        v_flex().gap(4).children([['tab','New tab','square-arrow-out-up-right'],['right','Beside','columns-2'],['down','Below','rows-2']].map(([place,label,icon])=>
          button(`open-${place}`,label,(_e,cx)=>this.open(place,cx),{disabled:!this.loaded,icon}))),{icon:'panel-right',iconOnly:true,height:116})));
    const frame=v_flex().id('sakwa-root').size_full().min_h(0).min_w(0)
      .on_size_change((size,cx)=>{if(this.width!==size.width){this.width=size.width;cx.notify();}})
      .when(this.framed,e=>e.rounded(10).border_1().border_color(t.border))
      .overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12);
    const root=v_flex().flex_1().min_h(0).min_w(0).p(10).gap(10);
    if(this.framed)frame.child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(text('Sakwa').text_size(13).font_semibold().flex_1()).child(tools));
    if(this.panel==='all'){root.child(this.archive(cx));return frame.child(root);}
    if(!this.framed)root.child(tools);
    return frame.child(root.children(this.visible().map(slot=>this.tile(slot))));
  }
}
