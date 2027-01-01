/* exported ProjectSync */
// Copyright (c) 2027 riteshvish02
//
// This program is free software; you can redistribute it and/or
// modify it under the terms of the The GNU Affero General Public
// License as published by the Free Software Foundation; either
// version 3 of the License, or (at your option) any later version.
//
// You should have received a copy of the GNU Affero General Public
// License along with this library; if not, write to the Free Software
// Foundation, 51 Franklin Street, Suite 500 Boston, MA 02110-1335 USA

// Prototype: share the blocks that changed instead of the whole project.

// Wait this long after a change, so that the parts of a new block go out together.
const SETTLE = 250;
// Look for changes that nothing reported, such as a value picked from a pie menu.
const CHECK = 1000;

class ProjectSync {
    constructor(activity, socket) {
        this.activity = activity;
        this.socket = socket;
        this.prefix = Math.random().toString(36).slice(2, 10);
        this.count = 0;
        this.shared = new Map(); // the project as the server has it: id -> block
        this.seen = new Map(); // the blocks on this screen when last compared: id -> text
        this.pending = []; // changes made here that the server has not confirmed yet
        this.joined = false;
        this.loading = false;
        this.pointerDown = false;

        socket.on("project-state", state => this.start(state));
        socket.on("project-change", change => {
            this.apply(this.shared, change);
            this.renderSoon();
        });
        socket.on("disconnect", () => (this.joined = false));
        document.addEventListener("pointerdown", () => (this.pointerDown = true), true);
        document.addEventListener("pointerup", () => (this.pointerDown = false), true);
        setInterval(() => this.send(), CHECK);
    }

    apply(blocks, { set, remove }) {
        remove.forEach(id => blocks.delete(id));
        Object.entries(set).forEach(([id, block]) => blocks.set(id, block));
    }

    liveBlocks() {
        return this.activity.blocks.blockList.filter(block => !block.trash);
    }

    // Read the blocks on the screen. Blocks refer to each other by id, not by position.
    read() {
        const live = this.liveBlocks();
        live.forEach(block => {
            if (!block.sharedId) block.sharedId = `${this.prefix}-${this.count++}`;
        });
        const project = JSON.parse(this.activity.prepareExport());
        return new Map(
            project.map(([, type, x, y, connections], i) => [
                live[i].sharedId,
                [type, x, y, connections.map(c => (c === null ? null : live[c].sharedId))]
            ])
        );
    }

    // What counts as a change. A mouse moves while the project plays, which is not a change
    // to its start block. A connected block gets its place from the block it is connected
    // to, and that can differ a little between screens.
    text([type, x, y, connections]) {
        const isStart = type[0] === "start" || type[0] === "drum";
        const place = connections[0] === null ? [x, y] : null;
        return JSON.stringify([isStart ? [type[0], type[1].collapsed] : type, place, connections]);
    }

    start({ blocks, users }) {
        this.joined = true;
        this.shared = new Map(Object.entries(blocks));
        if (users === 1 && this.shared.size === 0) {
            // First in the room, so this project becomes the shared one.
            this.seen.clear();
            this.pending = [];
            this.send();
            return;
        }
        if (this.seen.size === 0) this.remember();
        this.pending.forEach(change => this.emit(change));
        this.renderSoon();
    }

    remember() {
        this.seen = new Map([...this.read()].map(([id, block]) => [id, this.text(block)]));
    }

    send() {
        if (this.loading || this.pointerDown) return;
        const blocks = this.read();
        if (blocks.size === 0 && this.seen.size === 0) return;
        const change = { set: {}, remove: [...this.seen.keys()].filter(id => !blocks.has(id)) };
        const seen = new Map();
        blocks.forEach((block, id) => {
            seen.set(id, this.text(block));
            if (this.seen.get(id) !== seen.get(id)) change.set[id] = block;
        });
        this.seen = seen;
        if (Object.keys(change.set).length === 0 && change.remove.length === 0) return;
        this.pending.push(change);
        if (this.joined) this.emit(change);
    }

    sendSoon() {
        clearTimeout(this.sendTimer);
        this.sendTimer = setTimeout(() => this.send(), SETTLE);
    }

    emit(change) {
        const room_id = this.activity.room_id;
        this.socket.emit("project-change", { room_id, ...change }, () => {
            this.apply(this.shared, change);
            this.pending = this.pending.filter(other => other !== change);
        });
    }

    // Two users can connect different blocks to the same place. Keep only the connections
    // that both blocks agree on, so that the other block stays in the project, on its own.
    project() {
        const blocks = new Map(this.shared);
        this.pending.forEach(change => this.apply(blocks, change));
        const links = new Map();
        blocks.forEach(([, , , connections], id) =>
            links.set(
                id,
                connections.map(c => (c !== id && blocks.has(c) && blocks.get(c)[3].includes(id) ? c : null))
            )
        );
        // Two stacks that were put inside each other would make a loop.
        const safe = new Set();
        links.forEach((_, id) => {
            const path = new Set();
            for (let at = id; at !== null && !safe.has(at); at = links.get(at)[0]) {
                path.add(at);
                const parent = links.get(at)[0];
                if (path.has(parent)) {
                    links.set(parent, links.get(parent).map(c => (c === at ? null : c)));
                    links.get(at)[0] = null;
                }
            }
            path.forEach(at => safe.add(at));
        });
        const ids = [...blocks.keys()];
        const index = new Map(ids.map((id, i) => [id, i]));
        return {
            ids,
            data: ids.map((id, i) => {
                const [type, x, y] = blocks.get(id);
                return [i, type, x, y, links.get(id).map(c => (c === null ? null : index.get(c)))];
            }),
            same: ids.length === this.seen.size && ids.every(id => this.seen.get(id) === this.text(blocks.get(id)))
        };
    }

    renderSoon() {
        clearTimeout(this.renderTimer);
        this.renderTimer = setTimeout(() => this.render(), 100);
    }

    render() {
        // Do not take a block out of the user's hand.
        if (this.loading || this.pointerDown) return this.renderSoon();
        this.send();
        const { ids, data, same } = this.project();
        if (same) return;

        const { stage, blocks } = this.activity;
        this.loading = true;
        const finish = () => {
            document.removeEventListener("finishedLoading", finish);
            clearTimeout(timer);
            if (!this.loading) return;
            const shown = new Set(ids);
            this.seen = new Map(
                [...this.read()].filter(([id]) => shown.has(id)).map(([id, block]) => [id, this.text(block)])
            );
            this.loading = false;
        };
        const timer = setTimeout(finish, 5000);
        stage.removeAllEventListeners("trashsignal");
        stage.addEventListener("trashsignal", () => {
            stage.removeAllEventListeners("trashsignal");
            if (data.length === 0) return finish();
            document.addEventListener("finishedLoading", finish);
            const first = blocks.blockList.length;
            blocks.isLocalUpdate = false;
            blocks.loadNewBlocks(data);
            ids.forEach((id, i) => {
                if (blocks.blockList[first + i]) blocks.blockList[first + i].sharedId = id;
            });
        });
        this.activity.sendAllToTrash(false, true);
        this.activity._allClear(false);
        this.activity.refreshCanvas();
    }
}
