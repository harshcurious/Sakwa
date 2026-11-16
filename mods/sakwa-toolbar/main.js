import { View, svg } from 'gpui-kit';
import { h_flex } from 'gpui-base';
import { spaces, panes, focused, layout, shared, theme, props, run, notify } from 'herdr';
import { toggleSakwa, sakwaActive } from './navigation.js';

// Standalone Sakwa button for any layout. Place it as a layout block, for
// example beside a tab bar; props {bar:true} draws a tab-bar background.
// navigation.js is a copy of mods/sakwa/navigation.js (tests keep them equal).
const state=()=>({focus:focused(),spaces:spaces(),panes:panes(),layout:layout(),shared});

export default class SakwaToolbar extends View {
  toggle() {
    // Read live state at click time; a render-time snapshot can be stale.
    try { toggleSakwa(run,state()); }
    catch(e) { notify({title:'Sakwa',body:e.message,level:'error'}); }
  }
  render() {
    const t=theme(),bar=props()?.bar===true,on=sakwaActive(state());
    return h_flex().id('sakwa-toolbar').size_full().px(bar?10:4).items_center().justify_end()
      .when(bar,e=>e.bg(t.chrome).border_b(1).border_color(t.border))
      .child(h_flex().id('sakwa-toolbar-open').h(26).px(8).gap(5).flex_none()
        .items_center().rounded(6).text_size(12)
        .bg(on?t.selected:bar?t.chrome:t.background).text_color(on?t.foreground:t.muted)
        .hover(style=>style.bg(t.hover).text_color(t.foreground))
        .tooltip(on?'Hide Sakwa or go to the open note':'Show Sakwa notes')
        // Keep the press from dragging the window when the block uses window_drag.
        .on_mouse_down('left',(_event,cx)=>cx.stop_propagation())
        .on_click(()=>this.toggle())
        .child(svg('mods/sakwa/icon.svg').size(14).flex_none())
        .child('Sakwa'));
  }
}
