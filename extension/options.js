const $ = (id) => document.getElementById(id);
const ask = (req) => chrome.runtime.sendMessage(req);

async function refresh() {
  const s = await ask({ type: "status" });
  if (!s) return;
  $("state").textContent = s.connected && s.paired ? "Connected and paired. Agents can ask for logins; you approve each one on your computer."
    : s.connected ? "Connected, not paired yet." : "Not connected. Start the broker with: blindfill daemon";
  $("pair").hidden = !s.code;
  $("code").textContent = s.code || "";
  $("note").textContent = s.note || "";
  if (document.activeElement !== $("port")) $("port").value = s.port;
}

$("save").onclick = async () => {
  const r = await ask({ type: "set-port", port: $("port").value });
  $("note").textContent = r && r.error ? r.error : "Saved.";
};
$("forget").onclick = async () => {
  await ask({ type: "forget" });
  refresh();
};

refresh();
setInterval(refresh, 1000);
