import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import View from "phoenix_live_view/view";

import { version as liveview_version } from "../../package.json";

const form = (id, value = "") =>
  `<form id="form-${id}" phx-change="validate"><input id="input-${id}" name="${id}" value="${value}"></form>`;

const child = (id, parentId, content = "") =>
  `<div id="${id}" data-phx-session="abc" data-phx-static="" data-phx-parent-id="${parentId}">${content}</div>`;

const input = (id) =>
  document.getElementById(`input-${id}`) as HTMLInputElement;

const type = (id, value) => {
  input(id).value = value;
  input(id).dispatchEvent(new Event("input", { bubbles: true }));
};

// runs the callbacks of all resolved promises
const flush = () => new Promise((resolve) => setTimeout(resolve));

describe("form recovery", () => {
  let liveSocket;
  let views: Record<string, any>;
  let pushes: {
    view: any;
    event: string;
    cid?: number;
    value: string;
    reply: (resp?) => Promise<unknown>;
  }[];
  let connected: boolean;

  const stubJoin = (view) => {
    views[view.id] = view;
    view.joined = false;
    view.channel = {
      canPush: () => view.joined,
      leave: () => ({
        receive() {
          return this;
        },
      }),
      push(_event, payload) {
        const callbacks: Record<string, (resp) => void> = {};
        pushes.push({
          view,
          event: payload.event,
          cid: payload.cid,
          value: payload.value,
          reply: (resp = {}) => {
            callbacks.ok(resp);
            return flush();
          },
        });
        return {
          receive(status, callback) {
            callbacks[status] = callback;
            return this;
          },
        };
      },
    };
  };

  beforeEach(() => {
    views = {};
    pushes = [];
    connected = true;
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(View.prototype, "join").mockImplementation(function (this: any) {
      stubJoin(this);
    });
    liveSocket = new LiveSocket("/live", Socket);
    liveSocket.bindTopLevelEvents();
    liveSocket.isConnected = () => connected;
  });

  afterEach(() => {
    liveSocket.silenced = true;
    jest.useRealTimers();
    jest.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const deadRender = (content) => {
    document.body.innerHTML = `<div id="root" data-phx-main data-phx-session="abc" data-phx-static="">${content}</div>`;
    const view = liveSocket.newRootView(document.getElementById("root"));
    liveSocket.main = view;
    view.join();
  };

  const join = (id, html) => {
    views[id].joined = true;
    views[id].onJoin({ rendered: { s: [html] }, liveview_version });
  };

  const crash = (id) => {
    views[id].joined = false;
    views[id].onError("crash");
  };

  const disconnect = () => {
    connected = false;
    crash("root");
    connected = true;
  };

  const values = () => pushes.map(({ value }) => value);

  // joins the root, fills in the input and joins again after a disconnect
  const rejoin = (html) => {
    deadRender(html);
    join("root", html);
    input("root").value = "typed";
    disconnect();
    join("root", html);
  };

  test("tries again after the connection was lost during a rejoin", () => {
    rejoin(form("root"));
    expect(values()).toEqual(["_unused_root=&root=typed"]);

    disconnect();
    join("root", form("root"));
    expect(values()).toHaveLength(2);
  });

  test("abandons a form that crashed the view only until the view joined", () => {
    rejoin(form("root"));
    crash("root");
    join("root", form("root"));
    expect(values()).toHaveLength(1);
    expect(views.root.isJoinPending()).toBe(false);

    crash("root");
    join("root", form("root"));
    expect(values()).toHaveLength(2);
  });

  test("waits for all pushes of a JS command and respects their targets", async () => {
    const commands = JSON.stringify([
      ["push", { event: "first" }],
      ["push", { event: "outside", target: "#outside" }],
      ["push", { event: "component", target: 1 }],
    ]);
    rejoin(
      `<form id="form" phx-change='${commands}'><input id="input-root" name="root"></form><div data-phx-component="1" data-phx-view="root"></div>`,
    );
    expect(pushes.map(({ event, cid }) => [event, cid])).toEqual([
      ["first", undefined],
      ["component", 1],
    ]);

    await pushes[0].reply();
    expect(views.root.isJoinPending()).toBe(true);
    await pushes[1].reply();
    expect(views.root.isJoinPending()).toBe(false);
  });

  test("a selector target of a push has precedence over the phx-target of the form", () => {
    const commands = JSON.stringify([
      ["push", { event: "validate", target: "#other" }],
    ]);
    rejoin(
      `<div data-phx-component="1" data-phx-view="root"><form id="form" phx-target="1" phx-change='${commands}'><input id="input-root" name="root"></form></div><div id="other" data-phx-component="2" data-phx-view="root"></div>`,
    );
    expect(pushes.map(({ cid }) => cid)).toEqual([2]);
  });

  test("a nested JS.exec does not block a rejoin", () => {
    rejoin(
      `<form id="form" phx-change='[["exec",{"attr":"data-change","to":"#form"}]]' data-change='[["push",{"event":"validate"}]]'><input id="input-root" name="root"></form>`,
    );
    expect(views.root.isJoinPending()).toBe(false);
  });

  test("does not apply the join if the reply navigates away", async () => {
    rejoin(form("root"));
    const onJoinComplete = jest.spyOn(views.root, "onJoinComplete");
    jest
      .spyOn(views.root, "onLiveRedirect")
      .mockImplementation(() => views.root.destroy());

    await pushes[0].reply({ live_redirect: { to: "/other", kind: "push" } });
    expect(views.root.isDestroyed()).toBe(true);
    expect(onJoinComplete).not.toHaveBeenCalled();
  });

  test("does not apply an outdated join if the reply arrives after a rejoin", async () => {
    rejoin(form("root"));
    const onJoinComplete = jest.spyOn(views.root, "onJoinComplete");

    crash("root");
    join("root", form("root"));
    await pushes[0].reply();
    expect(onJoinComplete).toHaveBeenCalledTimes(1);
  });

  test("a child that crashes while its sibling joins is not patched with outdated HTML", () => {
    deadRender(child("child", "root") + child("slow", "root"));
    join("root", child("child", "root") + child("slow", "root"));
    const applyJoinPatch = jest.spyOn(views.child, "applyJoinPatch");
    join("child", "first");
    crash("child");
    join("child", "second");
    expect(views.root.isJoinPending()).toBe(true);

    join("slow", "");
    expect(views.root.isJoinPending()).toBe(false);
    expect(document.getElementById("child")!.textContent).toBe("second");
    expect(applyJoinPatch).toHaveBeenCalledTimes(1);
  });

  test("a child that crashes while its own child joins does not block the root", () => {
    const childHTML = child("grandchild", "child");
    deadRender(child("child", "root", childHTML));
    join("root", child("child", "root"));
    join("child", childHTML);
    const firstGrandchild = views.grandchild;
    crash("child");

    join("child", childHTML);
    expect(views.grandchild).not.toBe(firstGrandchild);
    expect(views.root.isJoinPending()).toBe(true);
    join("grandchild", "joined");

    expect(views.root.isJoinPending()).toBe(false);
    expect(views.child.isJoinPending()).toBe(false);
    expect(document.getElementById("grandchild")!.textContent).toBe("joined");
  });

  describe("on the first join", () => {
    test("tries again after the connection was lost during recovery", async () => {
      deadRender(form("root"));
      type("root", "typed");
      join("root", form("root"));
      expect(values()).toEqual(["root=typed"]);

      disconnect();
      join("root", form("root"));
      expect(values()).toEqual(["root=typed", "root=typed"]);
      await pushes[1].reply({ diff: { s: [form("root", "typed")] } });
      expect(views.root.isJoinPending()).toBe(false);
      expect(input("root").value).toBe("typed");
    });

    test("recovers again on a later rejoin after recovery crashed the view", async () => {
      deadRender(form("root"));
      type("root", "typed");
      join("root", form("root"));

      crash("root");
      join("root", form("root"));
      // abandoned, as it would crash again
      expect(values()).toEqual(["root=typed"]);
      expect(views.root.isJoinPending()).toBe(false);

      type("root", "later");
      crash("root");
      join("root", form("root"));
      expect(values()).toEqual(["root=typed", "root=later", "root=later"]);
    });

    test("does not run JS commands without a push again", () => {
      const commands = JSON.stringify([
        ["dispatch", { event: "changed", to: "#outside" }],
      ]);
      const html = `<form id="form" phx-change='${commands}'><input id="input-root" name="root"></form>`;
      deadRender(html);
      document.body.insertAdjacentHTML("beforeend", '<div id="outside"></div>');
      const listener = jest.fn();
      document.getElementById("outside")!.addEventListener("changed", listener);
      type("root", "typed");
      expect(listener).toHaveBeenCalledTimes(1);

      join("root", html);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(views.root.isJoinPending()).toBe(false);
    });

    describe.each(["root", "child"])("debounce in a %s view", (id) => {
      const html = (debounce) =>
        `<form id="form" phx-change="validate"><input id="input-${id}" name="${id}" phx-debounce="${debounce}"></form>`;

      const render = (content) =>
        deadRender(id === "root" ? content : child("child", "root", content));

      const joinAll = (content) => {
        if (id === "child") {
          join("root", child("child", "root"));
        }
        join(id, content);
      };

      test("an input that waits for blur is pushed once, on blur", () => {
        render(html("blur"));
        input(id).focus();
        type(id, "typed");
        joinAll(html("blur"));
        expect(values()).toEqual([]);
        expect(input(id).value).toBe("typed");

        input(id).blur();
        expect(values()).toEqual([`${id}=typed`]);
      });

      test("an input that waits for a timer is pushed once, after the timer", () => {
        jest.useFakeTimers();
        render(html(500));
        input(id).focus();
        type(id, "typed");
        joinAll(html(500));
        expect(values()).toEqual([]);

        jest.advanceTimersByTime(1000);
        expect(values()).toEqual([`${id}=typed`]);
      });

      test("an input is recovered if its debounce ended before the join", () => {
        jest.useFakeTimers();
        render(html(500));
        input(id).focus();
        type(id, "typed");
        input(id).blur();
        joinAll(html(500));
        expect(values()).toEqual([`${id}=typed`]);

        jest.advanceTimersByTime(1000);
        expect(values()).toEqual([`${id}=typed`]);
      });
    });

    test("runs other JS commands only once", () => {
      const commands = JSON.stringify([
        ["dispatch", { event: "changed", to: "#outside" }],
        ["push", { event: "validate" }],
      ]);
      const html = `<form id="form" phx-change='${commands}'><input id="input-root" name="root"></form>`;
      deadRender(html);
      document.body.insertAdjacentHTML("beforeend", '<div id="outside"></div>');
      const listener = jest.fn();
      document.getElementById("outside")!.addEventListener("changed", listener);
      type("root", "typed");
      join("root", html);
      expect(values()).toEqual(["root=typed"]);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    test("recovers the value of an input with its own phx-change", () => {
      const html = `<form id="form" phx-change="validate"><input id="input-root" name="root" phx-change="own"><input name="other"></form>`;
      deadRender(html);
      type("root", "typed");
      join("root", html);
      expect(pushes.map(({ event, value }) => [event, value])).toEqual([
        ["validate", "root=typed&_unused_other=&other="],
      ]);
    });

    test("does not recover unused forms if the first join is interrupted", () => {
      const html = form("root") + form("unused");
      deadRender(html);
      type("root", "typed");
      join("root", html);
      disconnect();
      join("root", html);
      expect(values()).toEqual(["root=typed", "root=typed"]);
    });

    test("does not recover a form that was reset before the child joined", () => {
      deadRender(child("child", "root", form("child")));
      type("child", "typed");
      join("root", child("child", "root"));
      input("child").form!.reset();
      join("child", form("child"));
      expect(pushes).toEqual([]);
    });

    test("recovers input made while a crashed child rejoins", () => {
      deadRender(child("child", "root") + child("slow", "root"));
      document.getElementById("child")!.innerHTML = form("child");
      join("root", child("child", "root") + child("slow", "root"));
      join("child", form("child"));
      crash("child");
      type("child", "typed");
      join("child", form("child"));
      expect(values()).toEqual(["child=typed"]);
    });

    test("recovers a debounced checkbox", () => {
      jest.useFakeTimers();
      const html = `<form id="form" phx-change="validate"><input type="checkbox" id="input-root" name="root" phx-debounce="500"></form>`;
      deadRender(html);
      input("root").checked = true;
      input("root").dispatchEvent(new Event("input", { bubbles: true }));
      join("root", html);
      expect(values()).toEqual(["root=on"]);
    });

    test("recovers input made after the root joined, but before the child", () => {
      deadRender(child("child", "root", form("child")));
      type("child", "te");
      join("root", child("child", "root"));
      type("child", "test");
      join("child", form("child"));
      expect(values()).toEqual(["child=test"]);
    });

    test("pushes input made while a joined child waits for its sibling", async () => {
      deadRender(child("child", "root", form("child")) + child("slow", "root"));
      join("root", child("child", "root") + child("slow", "root"));
      join("child", form("child"));

      type("child", "typed");
      expect(values()).toEqual(["child=typed"]);
      await pushes[0].reply({ diff: { s: [form("child", "typed")] } });

      join("slow", "");
      expect(views.root.isJoinPending()).toBe(false);
      expect(input("child").value).toBe("typed");
    });

    test("pushes input made while the form of a child is recovered", async () => {
      deadRender(child("child", "root", form("child")));
      type("child", "te");
      join("root", child("child", "root"));
      join("child", form("child"));
      type("child", "test");
      expect(values()).toEqual(["child=te", "child=test"]);

      await pushes[0].reply({ diff: { s: [form("child", "te")] } });
      await pushes[1].reply({ diff: { s: [form("child", "test")] } });
      expect(views.root.isJoinPending()).toBe(false);
      expect(input("child").value).toBe("test");
    });

    test("a child that crashes while its own child joins does not block the root", async () => {
      const childHTML = form("child") + child("grandchild", "child");
      deadRender(child("child", "root", childHTML));
      type("child", "typed");
      join("root", child("child", "root"));
      join("child", childHTML);
      await pushes[0].reply();
      const firstGrandchild = views.grandchild;
      crash("child");

      join("child", childHTML);
      await pushes[1].reply();
      expect(views.grandchild).not.toBe(firstGrandchild);
      expect(views.root.isJoinPending()).toBe(true);
      join("grandchild", "joined");

      expect(views.root.isJoinPending()).toBe(false);
      expect(views.child.isJoinPending()).toBe(false);
      expect(document.getElementById("grandchild")!.textContent).toBe("joined");
    });

    test("a destroyed child does not stay bound to its element", () => {
      deadRender(child("child", "root") + child("slow", "root"));
      join("root", child("child", "root") + child("slow", "root"));
      join("child", "");
      views.child.destroy();

      const el = document.getElementById("child")!;
      expect(() => new View(el, liveSocket, views.root)).not.toThrow();
    });
  });
});
