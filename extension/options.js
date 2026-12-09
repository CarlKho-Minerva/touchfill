const $ = (id) => document.getElementById(id);
const ask = (req) => chrome.runtime.sendMessage(req);

async function refresh() {
  const s = await ask({ type: "status" });
  if (!s) return;
  $("state").textContent = s.connected && s.paired ? "Connected and paired. Agents can ask for logins; you approve each one on your computer."
    : s.held ? "Not paired. The pairing was declined or nobody answered it, so this browser stopped asking. Press Pair again to ask once more."
    : s.connected ? "Connected, not paired yet." : "Not connected. Start the broker with: touchfill daemon";
  $("again").hidden = !s.held;
  $("pair").hidden = !s.code;
  $("code").textContent = s.code || "";
  $("note").textContent = s.note || "";
  if (document.activeElement !== $("port")) $("port").value = s.port;
}

$("save").onclick = async () => {
  const r = await ask({ type: "set-port", port: $("port").value });
  $("note").textContent = r && r.error ? r.error : "Saved.";
};
$("again").onclick = async () => {
  await ask({ type: "forget" }); // a new key, so the broker asks about it once
  refresh();
};
$("forget").onclick = async () => {
  await ask({ type: "forget" });
  refresh();
};

refresh();
setInterval(refresh, 1000);
