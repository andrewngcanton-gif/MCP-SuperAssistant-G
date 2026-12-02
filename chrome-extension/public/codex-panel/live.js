    "use strict";

    const nodes = Object.fromEntries(
      Array.from(document.querySelectorAll("[id]"), (node) => [node.id, node])
    );
    const picker = nodes["job-picker"];
    const reader = nodes.reader;
    const inExtension = ["chrome-extension:", "moz-extension:"].includes(window.location.protocol);
    const requestMode = inExtension ? "cors" : "same-origin";
    const settingsPanel = nodes["next-settings"];
    const nextForm = nodes["next-form"];
    const nextModel = nodes["next-model"];
    const nextEffort = nodes["next-effort"];
    const refreshMs = 750;
    const dayTime = new Intl.DateTimeFormat("zh-CN", {
      dateStyle: "short", timeStyle: "medium", hour12: false
    });
    const clock = new Intl.DateTimeFormat("zh-CN", {
      timeStyle: "medium", hour12: false
    });
    const statuses = new Map([
      ["queued", ["排队中", ""]],
      ["pending", ["等待中", ""]],
      ["running", ["执行中", "accent"]],
      ["completed", ["已完成", "good"]],
      ["failed", ["失败", "alert"]],
      ["error", ["错误", "alert"]],
      ["interrupted", ["已中断", "alert"]],
      ["closed", ["已关闭", ""]],
      ["shutdown", ["已关闭", ""]],
      ["cancelled", ["已取消", ""]],
      ["canceled", ["已取消", ""]],
      ["unknown", ["状态未知", ""]]
    ]);
    const teamStatuses = new Map([
      ["planned", ["待创建", ""]],
      ["started", ["已创建 · 待核验", "accent"]],
      ["verified", ["已核验", "good"]],
      ["mismatch", ["与指定设置不同", "alert"]],
      ["unverified", ["未能核验", ""]]
    ]);
    const eventKinds = new Map([
      ["command", "运行命令"],
      ["command_execution", "运行命令"],
      ["file", "文件变更"],
      ["file_change", "文件变更"],
      ["tool", "调用工具"],
      ["mcp_tool_call", "调用工具"],
      ["web_search", "网页搜索"],
      ["status", "状态"],
      ["error", "错误"]
    ]);
    const legacyPlaceholders = new Set(["Codex 已更新进度", "Codex 已生成答复", "Codex 正在整理答复"]);
    const planStatuses = new Map([
      ["pending", "待办"], ["inProgress", "进行中"], ["in_progress", "进行中"], ["completed", "完成"]
    ]);
    const efforts = new Map([
      ["none", "无"], ["minimal", "极低"], ["low", "低"], ["medium", "中"],
      ["high", "高"], ["xhigh", "极高"], ["max", "最高"], ["ultra", "超高"]
    ]);

    let jobs = [];
    let loaded = false;
    let online = false;
    let lastSync = null;
    let selectedJobId = "";
    let visibleJobId = "";
    let visibleThreadId = "";
    let threadTreeSignature = "";
    let threadButtons = new Map();
    let teamSignature = "";
    let teamButtons = [];
    const selectedThreads = new Map();
    let pickerSignature = "";
    let reading = { following: true, top: 0 };
    const feedRows = new Map();
    const drafts = new Map();
    let composerTarget = null;
    let modelCatalog = null;
    let defaults = null;
    let next = null;
    let settingsVersion = 0;
    let loadingSettings = false;
    let savingSettings = false;
    let editNext = false;
    let openingRequested = false;

    function text(value) {
      return typeof value === "string" ? value : "";
    }

    function apiUrl(name) {
      const base = inExtension ? "http://127.0.0.1:3008/codex/" : window.location.href;
      return new URL(`./${name}`, base);
    }

    function write(node, value) {
      if (node.textContent !== value) node.textContent = value;
    }

    function appendInline(parent, source) {
      const tokens = /(`+)([^\n]*?)\1|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
      let previous = 0;
      for (const match of source.matchAll(tokens)) {
        parent.append(source.slice(previous, match.index));
        const elem = document.createElement(match[1] ? "code" : match[3] ? "strong" : "a");
        elem.textContent = match[2] ?? match[3] ?? match[4];
        if (match[5]) {
          elem.href = match[5];
          elem.target = "_blank";
          elem.rel = "noopener noreferrer";
        }
        parent.append(elem);
        previous = match.index + match[0].length;
      }
      parent.append(source.slice(previous));
    }

    function renderMarkdown(source) {
      const result = document.createDocumentFragment();
      let paragraph = [], fence = "", codeLines = [], list = null;
      function finishParagraph() {
        if (!paragraph.length) return;
        const element = document.createElement("p");
        appendInline(element, paragraph.join("\n"));
        result.append(element);
        paragraph = [];
      }
      function finishCode() {
        const block = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = codeLines.join("\n");
        block.append(code);
        result.append(block);
        codeLines = [];
        fence = "";
      }
      for (const line of source.split(/\r\n?|\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
          if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) finishCode();
          else codeLines.push(line);
          continue;
        }
        if (marker) {
          finishParagraph();
          list = null;
          fence = marker[1];
          continue;
        }
        const bullet = /^\s*(?:([-*+])|(\d{1,9})[.)])\s+(.+)$/.exec(line);
        if (bullet) {
          finishParagraph();
          const type = bullet[1] ? "ul" : "ol";
          if (list?.localName !== type) {
            list = document.createElement(type);
            if (type === "ol") list.start = Number(bullet[2]);
            result.append(list);
          }
          const item = document.createElement("li");
          appendInline(item, bullet[3]);
          list.append(item);
          continue;
        }
        list = null;
        const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
        if (heading) {
          finishParagraph();
          const element = document.createElement("h" + heading[1].length);
          appendInline(element, heading[2]);
          result.append(element);
        } else if (line.trim()) {
          paragraph.push(line);
        } else {
          finishParagraph();
        }
      }
      if (fence) finishCode();
      finishParagraph();
      return result;
    }

    function writeFeedText(view, kind, value) {
      const markdown = kind === "final" || kind === "commentary" || kind === "reasoning";
      if (view.lastText === value && view.copy.dataset.format === (markdown ? "markdown" : "plain")) return;
      view.lastText = value;
      view.copy.dataset.format = markdown ? "markdown" : "plain";
      if (markdown) view.copy.replaceChildren(renderMarkdown(value));
      else write(view.copy, value);
    }

    function dateFor(value) {
      if (!Number.isFinite(value) || value <= 0) return null;
      const date = new Date(value * 1000);
      return Number.isNaN(date.getTime()) ? null : date;
    }

    function timeLabel(value, formatter = dayTime) {
      const date = dateFor(value);
      return date ? formatter.format(date) : "—";
    }

    function tone(node, label, kind = "") {
      write(node, label);
      node.dataset.tone = kind;
    }

    function effortLabel(effort) {
      return efforts.has(effort) ? `${efforts.get(effort)} · ${effort}` : effort;
    }

    function selectionOf(value) {
      return { model: text(value.model), reasoning_effort: text(value.reasoning_effort) };
    }

    function applyNext(value) {
      if (!value || typeof value !== "object") return;
      const incoming = selectionOf(value);
      const changed = !next || next.model !== incoming.model || next.reasoning_effort !== incoming.reasoning_effort;
      next = incoming;
      if (changed) {
        settingsVersion++;
        if (!editNext && !savingSettings) renderNextForm();
      }
      const active = next.model || next.reasoning_effort;
      write(nodes["next-indicator"], active ? " · 已预设" : "");
      const local = defaults?.model ? `本机模型 ${defaults.model}` : "本机默认设置";
      const baseEffort = defaults?.reasoning_effort;
      const effective = next.reasoning_effort || (next.model ? "" : baseEffort);
      const caption = active
        ? `下一单预设 · ${next.model || local} · ${effortLabel(effective) || "模型默认推理等级"}`
        : `本机默认 · ${local}${baseEffort ? ` · ${effortLabel(baseEffort)}` : ""}`;
      write(nodes["next-current"], caption);
    }

    function nextFeedback(message, failed = false) {
      const feedback = nodes["next-feedback"];
      write(feedback, message);
      feedback.classList.toggle("error-text", failed);
      feedback.hidden = !message;
    }

    function renderEfforts(preferred = "") {
      const model = modelCatalog.find((candidate) => candidate.model === (nextModel.value || defaults?.model));
      const fallback = nextModel.value ? model?.default_effort : defaults?.reasoning_effort || model?.default_effort;
      const hint = fallback ? `默认 · ${effortLabel(fallback)}` : "默认";
      nextEffort.replaceChildren(new Option(hint, ""));
      if (model) {
        for (const effort of model.efforts) nextEffort.add(new Option(effortLabel(effort), effort));
      }
      if (preferred && !Array.from(nextEffort.options).some((option) => option.value === preferred)) {
        nextEffort.add(new Option(effortLabel(preferred), preferred));
      }
      nextEffort.value = preferred;
    }

    function renderNextForm() {
      if (!modelCatalog) return;
      const current = next || { model: "", reasoning_effort: "" };
      const label = defaults?.model ? `沿用本机 · ${defaults.model}` : "沿用本机";
      nextModel.replaceChildren(new Option(label, ""));
      for (const model of modelCatalog) nextModel.add(new Option(model.model, model.model));
      if (current.model && !modelCatalog.some((model) => model.model === current.model)) {
        nextModel.add(new Option(current.model, current.model));
      }
      nextModel.value = current.model;
      renderEfforts(current.reasoning_effort);
      nextForm.hidden = false;
    }

    async function readSettings() {
      if (loadingSettings) return;
      loadingSettings = true;
      const version = settingsVersion;
      nodes["next-retry"].hidden = true;
      nextFeedback("正在读取模型…");
      try {
        const response = await fetch(apiUrl("models"), {
          mode: requestMode, cache: "no-store", signal: AbortSignal.timeout(4000)
        });
        const data = await response.json();
        if (!response.ok || !Array.isArray(data?.models)) {
          throw new Error(text(data?.error) || `HTTP ${response.status}`);
        }
        modelCatalog = data.models.filter((model) => text(model?.model) && Array.isArray(model.efforts));
        defaults = selectionOf(data.defaults || {});
        applyNext(version === settingsVersion ? (data.next || next) : next);
        renderNextForm();
        nextFeedback("");
      } catch (error) {
        nextFeedback(`读取模型失败。${error.message}`, true);
        nodes["next-retry"].hidden = false;
      } finally {
        loadingSettings = false;
      }
    }

    async function saveSettings(event) {
      event.preventDefault();
      if (savingSettings || !modelCatalog) return;
      savingSettings = true;
      settingsVersion++;
      const model = nextModel.value;
      const reasoning_effort = nextEffort.value;
      nextModel.disabled = nextEffort.disabled = true;
      nodes["next-save"].disabled = nodes["next-reset"].disabled = true;
      nextFeedback("正在保存…");
      try {
        const response = await fetch(apiUrl("next"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, reasoning_effort }),
          mode: requestMode,
          signal: AbortSignal.timeout(4000)
        });
        const data = await response.json();
        if (!response.ok || !data?.next || data?.error) {
          throw new Error(text(data?.error) || `HTTP ${response.status}`);
        }
        editNext = false;
        applyNext(data.next);
        renderNextForm();
        nextFeedback("");
      } catch (error) {
        nextFeedback(`保存失败。${error.message}`, true);
      } finally {
        settingsVersion++;
        savingSettings = false;
        nextModel.disabled = nextEffort.disabled = false;
        nodes["next-save"].disabled = nodes["next-reset"].disabled = false;
      }
    }

    function connectionState() {
      if (online) {
        tone(nodes.connection, "已连接", "good");
        nodes["connection-note"].hidden = true;
      } else {
        tone(nodes.connection, "连接中断", "alert");
        const note = nodes["connection-note"];
        write(note, lastSync ? `保留 ${clock.format(lastSync)} 取得的记录，正在重试。` : "正在重试。");
        note.hidden = false;
      }
    }

    function refreshPicker() {
      const options = jobs.map((job) => {
        const title = text(job.task).replace(/\s+/g, " ").trim();
        const brief = title.length > 42 ? `${title.slice(0, 42)}…` : title;
        return [job.job_id, `${timeLabel(job.started_at, clock)}　${brief || "未命名任务"}`];
      });
      if (selectedJobId && !jobs.some((job) => job.job_id === selectedJobId)) {
        options.push([selectedJobId, "所选任务已不可用"]);
      }
      const signature = JSON.stringify(options);
      // Let the browser keep its native select open while the user is choosing.
      if (signature !== pickerSignature && document.activeElement !== picker) {
        picker.replaceChildren(new Option("跟随最新", ""));
        for (const [id, label] of options) picker.add(new Option(label, id));
        pickerSignature = signature;
      }
      if (picker.value !== selectedJobId) picker.value = selectedJobId;
    }

    function getThreads(job) {
      const threads = new Map();
      const rootId = text(job.root_thread_id);
      const snapshots = Array.isArray(job.threads) ? job.threads : [];
      for (const thread of snapshots) {
        const id = text(thread?.thread_id);
        if (id) threads.set(id, thread);
      }
      const rootSnapshot = threads.get(rootId);
      const root = {
        ...rootSnapshot, ...job, thread_id: rootId, label: "主线程",
        model: text(rootSnapshot?.model) || text(job.model),
        reasoning_effort: text(rootSnapshot?.reasoning_effort) || text(job.reasoning_effort),
        active_turn_id: rootSnapshot?.active_turn_id ?? job.active_turn_id,
        direct_input: rootSnapshot?.direct_input ?? job.direct_input,
        timeline: rootSnapshot?.timeline ?? job.timeline,
        events: Array.isArray(rootSnapshot?.events) ? rootSnapshot.events : job.events,
        plan: rootSnapshot?.plan ?? job.plan,
        result: text(job.result) || rootSnapshot?.result,
        error: text(job.error) || rootSnapshot?.error
      };
      threads.delete(rootId);
      return { root, threads };
    }

    function threadTitle(thread) {
      const label = text(thread.label) || "子代理";
      const taskName = text(thread.task_name);
      return taskName && taskName !== label ? `${label} · ${taskName}` : label;
    }

    function renderThreadTree(job, root, threads, selectedId) {
      const entries = [root, ...threads.values()];
      const signature = JSON.stringify([job.job_id, entries.map((thread) => [
        thread.thread_id, thread.parent_id, threadTitle(thread)
      ])]);
      if (signature !== threadTreeSignature) {
        threadTreeSignature = signature;
        const previousFocus = document.activeElement;
        const focusedId = [...threadButtons].find(([, button]) => button === previousFocus)?.[0];
        threadButtons = new Map();
        const children = new Map();
        for (const [id, thread] of threads) {
          const parentId = text(thread.parent_id);
          const parent = parentId !== id && threads.has(parentId) ? parentId : root.thread_id;
          if (!children.has(parent)) children.set(parent, []);
          children.get(parent).push(thread);
        }
        const seen = new Set();

        function appendThread(list, thread) {
          const id = thread.thread_id;
          if (seen.has(id)) return;
          seen.add(id);
          const item = document.createElement("li");
          const button = document.createElement("button");
          const name = document.createElement("span");
          button.type = "button";
          button.className = "thread-row";
          button.setAttribute("aria-controls", "conversation");
          write(name, threadTitle(thread));
          button.append(name);
          button.addEventListener("click", () => selectThread(id));
          threadButtons.set(id, button);
          list.append(item);
          item.append(button);
          const descendants = children.get(id);
          if (descendants?.length) {
            const group = document.createElement("ul");
            group.className = "thread-tree";
            for (const child of descendants) appendThread(group, child);
            if (group.firstElementChild) item.append(group);
          }
        }

        nodes.threads.replaceChildren();
        appendThread(nodes.threads, root);
        // Keep threads reachable if their parent data form a cycle.
        for (const thread of threads.values()) appendThread(nodes.threads, thread);
        if (focusedId !== undefined) threadButtons.get(focusedId)?.focus({ preventScroll: true });
      }
      for (const [id, button] of threadButtons) button.setAttribute("aria-pressed", String(id === selectedId));
    }

    function renderTeam(job, team, threads, selectedId) {
      nodes["requested-team"].hidden = !team.length;
      const members = team.map((member) => {
        const id = text(member.thread_id);
        return {
          id: threads.has(id) ? id : "",
          name: text(member.name) || "子代理",
          task: text(member.task),
          status: text(member.status),
          settings: [text(member.role), text(member.model), effortLabel(member.reasoning_effort)].filter(Boolean)
        };
      });
      const signature = JSON.stringify([job.job_id, members]);
      if (signature !== teamSignature) {
        teamSignature = signature;
        const focusedIndex = teamButtons.find(({ button }) => button === document.activeElement)?.index;
        teamButtons = [];
        const list = nodes["team-members"];
        list.replaceChildren();

        members.forEach((member, index) => {
          const item = document.createElement("li");
          const row = document.createElement(member.id ? "button" : "div");
          const name = document.createElement("span");
          const status = document.createElement("span");
          const [label, kind] = teamStatuses.get(member.status) || ["状态未知", ""];
          item.className = "team-member";
          row.className = "thread-row";
          status.className = "tag";
          write(name, member.name);
          tone(status, label, kind);
          row.append(name, status);
          if (member.settings.length) {
            const settings = document.createElement("span");
            settings.className = "team-request small";
            write(settings, `指定设置 · ${member.settings.join(" · ")}`);
            row.append(settings);
          }
          if (member.id) {
            row.type = "button";
            row.setAttribute("aria-controls", "conversation");
            row.addEventListener("click", () => selectThread(member.id));
            teamButtons.push({ id: member.id, index, button: row });
          } else if (member.task) {
            const assignment = document.createElement("span");
            assignment.className = "team-request team-assignment small";
            assignment.title = member.task;
            write(assignment, member.task);
            row.append(assignment);
          }
          item.append(row);
          list.append(item);
        });
        teamButtons.find(({ index }) => index === focusedIndex)?.button.focus({ preventScroll: true });
      }
      for (const { id, button } of teamButtons) button.setAttribute("aria-pressed", String(id === selectedId));
    }

    function selectThread(id) {
      if (!visibleJobId) return;
      selectedJobId = visibleJobId;
      selectedThreads.set(visibleJobId, id);
      render();
    }

    const feedLabels = new Map([
      ["user", "你"], ["reasoning", "思考摘要"], ["commentary", "Codex"], ["final", "Codex 答复"],
      ["command", "运行命令"], ["file", "文件变更"], ["mcp", "调用 MCP"], ["tool", "调用工具"],
      ["collab", "调度子代理"], ["plan", "计划"], ["web", "网页搜索"], ["error", "错误"], ["status", "状态"]
    ]);

    function historicalFeed(thread) {
      const legacyKinds = new Map([
        ["summary", "reasoning"], ["message", "commentary"], ["command_execution", "command"],
        ["command", "command"], ["file_change", "file"], ["file", "file"], ["mcp_tool_call", "mcp"],
        ["web_search", "web"], ["tool", "tool"], ["error", "error"], ["status", "status"],
        ["thread", "status"], ["turn", "status"]
      ]);
      const rows = [];
      for (const [index, event] of (thread.events || []).entries()) {
        const body = text(event?.text);
        const kind = legacyKinds.get(event?.kind);
        if (!kind || !body || legacyPlaceholders.has(body)) continue;
        rows.push({ id: `legacy-${event.seq ?? index}`, kind, text: body, at: event.time,
          seq: event.seq ?? index, status: event.streaming ? "running" : "completed" });
      }
      const plan = thread.plan;
      if (Array.isArray(plan?.steps) && plan.steps.length) {
        const lines = plan.steps.map((step) => [planStatuses.get(step.status), text(step.step)].filter(Boolean).join(" · "));
        rows.push({ id: "legacy-plan", kind: "plan", text: [text(plan.explanation), ...lines].filter(Boolean).join("\n"),
          at: plan.time, seq: Number.isFinite(plan.seq) ? plan.seq : Number.MAX_SAFE_INTEGER });
        rows.sort((a, b) => a.seq - b.seq);
      }
      return rows;
    }

    function renderFeed(thread) {
      const rows = Array.isArray(thread.timeline) ? thread.timeline.slice() : historicalFeed(thread);
      const answer = text(thread.result);
      if (answer && !rows.some((row) => row.kind === "final" || (row.kind === "commentary" && row.text === answer))) {
        rows.push({ id: "saved-final", kind: "final", text: answer, at: thread.finished_at });
      }
      const present = new Set();
      let previous = null;
      for (const row of rows) {
        if (!row || !row.id || present.has(row.id)) continue;
        present.add(row.id);
        let view = feedRows.get(row.id);
        if (!view) {
          const li = document.createElement("li");
          const header = document.createElement("div");
          const label = document.createElement("strong");
          const state = document.createElement("span");
          const time = document.createElement("time");
          const copy = document.createElement("div");
          const code = document.createElement("pre");
          li.className = "feed-row";
          li.dataset.itemId = row.id;
          header.className = "feed-heading";
          state.className = "feed-state";
          copy.className = "feed-copy";
          code.className = "feed-code";
          header.append(label, state, time);
          li.append(header, copy, code);
          view = { li, label, state, time, copy, code };
          feedRows.set(row.id, view);
        }
        // Preserve selection, scroll and element identity while live deltas fill this item.
        const next = previous ? previous.nextElementSibling : nodes.messages.firstElementChild;
        if (next !== view.li) nodes.messages.insertBefore(view.li, next);
        previous = view.li;
        const kind = text(row.kind);
        view.li.dataset.kind = kind;
        view.li.dataset.status = text(row.status);
        write(view.label, text(row.title) || feedLabels.get(kind) || eventKinds.get(kind) || "Codex");
        const state = row.status === "running" ? (kind === "reasoning" ? "思考中" : "进行中")
          : row.status === "failed" ? "失败" : row.status === "interrupted" ? "已中断" : "";
        write(view.state, state);
        write(view.time, dateFor(row.at) ? timeLabel(row.at, clock) : "");
        writeFeedText(view, kind, text(row.text));
        write(view.code, text(row.detail));
      }
      for (const [id, view] of feedRows) {
        if (!present.has(id)) { view.li.remove(); feedRows.delete(id); }
      }
      write(nodes["no-messages"], terminalThread(thread) ? "这条线程没有留下可显示的对话。" : "等待 Codex 发来第一条消息…");
      nodes["no-messages"].hidden = present.size > 0;
    }

    function terminalThread(thread) {
      return ["completed", "failed", "error", "interrupted", "closed", "shutdown", "cancelled", "canceled"].includes(thread.status);
    }

    function updateComposer() {
      if (!composerTarget) return;
      const { turn, name, draft, canSteer, directDenied } = composerTarget;
      const usable = online && canSteer && Boolean(turn);
      const input = nodes["steer-input"];
      input.readOnly = !usable || draft.sending;
      nodes["steer-send"].disabled = !usable || draft.sending || !input.value.trim();
      write(nodes["steer-send"], draft.sending ? "发送中…" : "发送");
      write(nodes["steer-target"], usable ? `给${name}追加指令` : !online ? `${name} · 服务离线` :
        directDenied ? `${name} · 由父线程接收指令` : `${name} · 当前没有可追加指令的回合`);
      write(nodes["steer-feedback"], draft.notice);
      nodes["steer-feedback"].hidden = !draft.notice;
      nodes["steer-feedback"].classList.toggle("error-text", draft.failed);
    }

    function renderComposer(job, thread) {
      const id = text(thread.thread_id);
      const turn = text(thread.active_turn_id);
      const key = JSON.stringify([job, id, turn]);
      if (!drafts.has(key)) drafts.set(key, { value: "", sending: false, notice: "", failed: false, attempt: null });
      const draft = drafts.get(key);
      if (composerTarget?.key !== key) {
        nodes["steer-input"].value = draft.value;
        // Keep unsent drafts on a thread switch, discard inactive empty entries.
        if (composerTarget && !composerTarget.draft.value && !composerTarget.draft.sending) drafts.delete(composerTarget.key);
      }
      const directDenied = thread.direct_input === false && Boolean(turn);
      const canSteer = Boolean(id) && !terminalThread(thread) && !directDenied;
      composerTarget = { job, id, turn, key, draft, name: threadTitle(thread), canSteer, directDenied };
      nodes["steer-form"].hidden = false;
      updateComposer();
    }

    async function sendInstruction(event) {
      event.preventDefault();
      const target = composerTarget;
      if (!target || nodes["steer-send"].disabled) return;
      const { draft, id, turn, job } = target;
      const message = draft.value.trim();
      if (!message || !target.canSteer || !turn || draft.sending || !online) return;
      const request = draft.attempt?.text === message ? draft.attempt :
        { request_id: crypto.randomUUID(), turn_id: turn, text: message };
      draft.attempt = request;
      draft.sending = true;
      draft.notice = ""; draft.failed = false;
      updateComposer();
      try {
        const url = apiUrl(`jobs/${encodeURIComponent(job)}/threads/${encodeURIComponent(id)}/steer`);
        const response = await fetch(url, { method: "POST", mode: requestMode,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal: AbortSignal.timeout(16000) });
        const ack = await response.json();
        if (!response.ok || !ack.ok) throw new Error(text(ack.error) || `HTTP ${response.status}`);
        if (ack.request_id !== request.request_id || ack.thread_id !== id || ack.turn_id !== turn) {
          throw new Error("回执没有匹配这条指令。");
        }
        draft.value = "";
        draft.attempt = null;
        draft.notice = "Codex 已接收。";
        if (composerTarget?.key === target.key) nodes["steer-input"].value = "";
      } catch (error) {
        draft.notice = `未取得发送确认。${error.message}`;
        draft.failed = true;
      } finally {
        draft.sending = false;
        if (composerTarget?.key === target.key) updateComposer();
      }
    }

    nodes["steer-input"].addEventListener("input", () => {
      if (!composerTarget) return;
      const draft = composerTarget.draft;
      draft.value = nodes["steer-input"].value;
      draft.notice = "";
      updateComposer();
    });
    nodes["steer-input"].addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        nodes["steer-form"].requestSubmit();
      }
    });
    nodes["steer-form"].addEventListener("submit", sendInstruction);

    function renderJob(thread, isRoot, requested) {
      const status = text(thread.status);
      const [label, kind] = statuses.get(status) || ["状态未知", ""];
      tone(nodes["job-status"], label, kind);
      const nativeTask = text(thread.task);
      const requestedTask = !isRoot && !nativeTask ? text(requested?.task) : "";
      const heading = requestedTask ? "Gemini 指定的任务" : "子代理任务";
      write(nodes["task-heading"], isRoot ? "Gemini 派单" : heading);
      write(nodes["conversation-heading"], threadTitle(thread));
      const role = text(thread.role);
      nodes["thread-context"].hidden = !role;
      write(nodes["thread-context"], role);
      write(nodes.task, nativeTask || requestedTask || (isRoot ? "暂无派单文字。" : "本机 Codex 尚未提供这条派单的原文。"));
      const model = text(thread.model);
      nodes.model.parentElement.hidden = !isRoot && !model;
      write(nodes.model, model || "未知");
      const effort = text(thread.reasoning_effort);
      nodes.effort.parentElement.hidden = !isRoot && !effort;
      write(nodes.effort, effortLabel(effort) || "未知");
      write(nodes.started, timeLabel(thread.started_at));
      write(nodes.finished, timeLabel(thread.finished_at));

      const error = text(thread.error);
      const failed = status === "failed" || status === "error" || Boolean(error);
      renderFeed(thread);
      renderComposer(visibleJobId, thread);
      nodes.failure.hidden = !failed || [...feedRows.values()].some((view) => view.li.dataset.kind === "error" && view.copy.textContent === error);
      write(nodes.failure, failed ? (error || "服务未提供错误详情。") : "");
    }

    function latestReaderTop() {
      return Math.max(0, reader.scrollHeight - reader.clientHeight);
    }

    function updateFollowButton() {
      nodes["follow-latest"].hidden = !visibleJobId || reading.following;
    }

    function recordReaderScroll() {
      if (!visibleJobId || Math.abs(reader.scrollTop - reading.top) <= 1) return;
      reading.top = reader.scrollTop;
      reading.following = Math.abs(reading.top - latestReaderTop()) <= 24;
      updateFollowButton();
    }

    function restoreReaderPosition(restoring) {
      if (visibleJobId && reading.following) reader.scrollTop = latestReaderTop();
      else if (restoring) reader.scrollTop = reading.top;
      // The scroll event is asynchronous, so record this programmatic move now.
      reading.top = reader.scrollTop;
      updateFollowButton();
    }

    function render() {
      refreshPicker();
      const job = selectedJobId ? jobs.find((candidate) => candidate.job_id === selectedJobId) : jobs[0];
      const jobId = job?.job_id || "";
      const tree = job ? getThreads(job) : null;
      const thread = tree && (tree.threads.get(selectedThreads.get(jobId)) || tree.root);
      const threadId = thread?.thread_id || "";
      const isRoot = thread === tree?.root;
      const viewThreadId = isRoot ? "" : threadId;
      const changed = visibleJobId !== jobId || visibleThreadId !== viewThreadId;
      if (changed) {
        if (visibleJobId !== jobId) nodes["requested-team"].open = false;
        visibleJobId = jobId;
        visibleThreadId = viewThreadId;
        reading = { following: true, top: 0 };
        nodes.messages.replaceChildren();
        feedRows.clear();
      }
      if (!job) { composerTarget = null; nodes["steer-form"].hidden = true; }
      nodes.details.hidden = !job;
      nodes.empty.hidden = Boolean(job);
      const sidebar = nodes["thread-sidebar"];
      sidebar.hidden = !job;
      if (job && tree && thread) {
        const team = Array.isArray(job.team) ? job.team.filter((member) => member && typeof member === "object") : [];
        const requested = isRoot ? null : team.find((member) => member.thread_id === threadId);
        const sidebarTop = sidebar.scrollTop;
        renderThreadTree(job, tree.root, tree.threads, threadId);
        renderTeam(job, team, tree.threads, threadId);
        if (sidebar.scrollTop !== sidebarTop) sidebar.scrollTop = sidebarTop;
        renderJob(thread, isRoot, requested);
      } else if (!loaded) {
        write(nodes.empty, "正在等待服务返回任务。");
      } else if (selectedJobId) {
        write(nodes.empty, "所选任务已不可用。可选择其他任务或跟随最新任务。");
      } else {
        write(nodes.empty, "暂无任务。Gemini 派单后，任务会显示在这里。");
      }
      restoreReaderPosition(changed);
    }

    reader.addEventListener("scroll", recordReaderScroll, { passive: true });
    new ResizeObserver(() => { if (reading.following) restoreReaderPosition(false); }).observe(reader);
    nodes["follow-latest"].addEventListener("click", () => {
      reading.following = true;
      if (document.activeElement === nodes["follow-latest"]) reader.focus({ preventScroll: true });
      restoreReaderPosition(false);
    });
    picker.addEventListener("change", () => {
      selectedJobId = picker.value;
      render();
    });
    picker.addEventListener("blur", refreshPicker);
    nodes["toggle-threads"].addEventListener("click", () => {
      const sidebar = nodes["thread-sidebar"];
      const collapsed = sidebar.dataset.collapsed !== "true";
      sidebar.dataset.collapsed = String(collapsed);
      nodes["toggle-threads"].setAttribute("aria-expanded", String(!collapsed));
      write(nodes["toggle-threads"], collapsed ? "展开" : "收起");
    });
    settingsPanel.addEventListener("toggle", () => {
      if (settingsPanel.open && !openingRequested) {
        openingRequested = true;
        readSettings();
      }
    });
    nodes["next-retry"].addEventListener("click", readSettings);
    nextModel.addEventListener("change", () => {
      editNext = true;
      renderEfforts();
    });
    nextEffort.addEventListener("change", () => { editNext = true; });
    nodes["next-reset"].addEventListener("click", () => {
      editNext = true;
      nextModel.value = "";
      renderEfforts();
      nextFeedback("点击「保存下一单」清除预设。");
    });
    nextForm.addEventListener("submit", saveSettings);

    async function refresh() {
      const started = performance.now();
      const version = settingsVersion;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(apiUrl("jobs"), {
          cache: "no-store",
          mode: requestMode,
          signal: controller.signal
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!Array.isArray(data?.jobs)) throw new Error("Invalid jobs response");
        jobs = data.jobs.filter((job) => typeof job?.job_id === "string" && job.job_id);
        if (!savingSettings && version === settingsVersion) applyNext(data.next);
        loaded = true;
        online = true;
        lastSync = new Date();
      } catch {
        online = false;
      } finally {
        clearTimeout(timeout);
        connectionState();
        render();
        const elapsed = performance.now() - started;
        setTimeout(refresh, Math.max(250, refreshMs - elapsed));
      }
    }

    refresh();
