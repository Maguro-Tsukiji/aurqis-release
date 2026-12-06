import { observePaneState, openPane } from "aurqis-underlay-pane";

const surface = document.querySelector("textarea");
const socket = new WebSocket(decodeURIComponent(location.hash.slice(1)));
let active;
socket.onmessage = ({ data }) => {
  const { session, type, url } = JSON.parse(data);
  if (type === "pane.open") {
    active?.close();
    const unsubscribe = observePaneState(session, state => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(state));
      if (state.type === "pane.closed") {
        unsubscribe();
        if (active?.session === session) active = undefined;
      }
    });
    active = openPane(surface, { session, url });
  } else if (active?.session === session) {
    if (type === "pane.navigate") active.navigate(url);
    if (type === "pane.resize") active.resize();
    if (type === "pane.close") active.close();
  }
};
socket.onclose = () => active?.close();
