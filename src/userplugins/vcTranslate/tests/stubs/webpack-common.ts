/**
 * Stand-in for Vencord's `@webpack/common`, aliased in vitest.config.ts.
 *
 * Everything the plugin touches, and nothing else. State lives in exported
 * mutable containers so a test can drive Discord's side of the conversation
 * (dispatch a Flux event, populate a channel's message history) and inspect the
 * results (which toasts were shown).
 */

/* ---------------------------------------------------------------- React --- */

/**
 * Just enough React to call a function component directly and look at what it
 * returned. `createElement` produces a plain inspectable object rather than a
 * real element — the accessory's contract under test is "renders nothing" vs.
 * "renders the failure marker" vs. "renders the translation", which is
 * observable without a renderer.
 */
export const React = {
    useReducer<S>(_reducer: unknown, initial: S): [S, () => void] {
        return [initial, () => { }];
    },
    useEffect(_fn: unknown, _deps?: unknown): void { },
    useLayoutEffect(_fn: unknown, _deps?: unknown): void { },
    useRef<T>(initial: T): { current: T; } {
        return { current: initial };
    },
    useState<S>(initial: S | (() => S)): [S, (next: S) => void] {
        return [typeof initial === "function" ? (initial as () => S)() : initial, () => { }];
    },
    createElement(type: unknown, props: unknown, ...children: unknown[]) {
        return { type, props, children };
    },
    cloneElement(element: any, props: unknown) {
        return { ...element, props: { ...(element?.props ?? {}), ...(props as object) } };
    },
    Fragment: "Fragment"
};

/* --------------------------------------------------------------- Tooltip -- */

/**
 * Discord's Tooltip (Vencord's `Tooltip`, @webpack/common), as an inspectable
 * tag: the tooltip's own props (its `text`, `forceOpen`...) stay on the node,
 * and its child is rendered by calling the children function, as Discord's
 * Tooltip.render does, with the handlers it would pass.
 */
export const tooltipHandlers = {
    onClick() { }, onMouseEnter() { }, onMouseLeave() { }, onContextMenu() { }, onFocus() { }, onBlur() { }
};
let tooltipThrows = false;
/** Discord's Tooltip throws while it renders (a Discord update changed its contract). */
export function __stubTooltipThrows(throws = true): void {
    tooltipThrows = throws;
}
let tooltipRendersText = false;
/** The tooltip's text is rendered in the same tree (as Discord's layer is, in React's tree), so its errors reach the same boundary. */
export function __stubTooltipRendersText(renders = true): void {
    tooltipRendersText = renders;
}
export function Tooltip(props: { children: unknown; [k: string]: unknown; }) {
    if (tooltipThrows) throw new Error("Tooltip changed");
    const { children, ...rest } = props;
    // JSX hands the children function over directly; the stub's createElement as [fn].
    const render = Array.isArray(children) ? children[0] : children;
    const child = typeof render === "function" ? render(tooltipHandlers) : null;
    return { type: "discord-tooltip", props: rest, children: tooltipRendersText ? [child, rest.text] : [child] };
}

/* ---------------------------------------------------------------- Toasts -- */

export interface StubToast {
    id: string;
    text: string;
    variant: "default" | "success" | "critical";
    position?: "top" | "bottom";
    duration?: number;
}

export const shownToasts: StubToast[] = [];

/** Every call that was NOT a valid ToastData object, as passed. Must stay empty. Deliberately NOT cleared by __resetWebpackCommon: tests/toastGuard.setup.ts checks and clears it after every test. */
export const badToastCalls: unknown[][] = [];

let toastSeq = 0;
let toastThrows: Error | null = null;

/** Discord's toast function throws (a Discord update broke it). */
export function __stubShowToastThrows(err: Error | null = new Error("Discord toast broke")): void {
    toastThrows = err;
}

const TOAST_VARIANTS = ["default", "success", "critical"];
const TOAST_KEYS = ["text", "variant", "position", "duration", "icon", "iconColor"];

/**
 * Vencord's `showToast(data: ToastData)` (@webpack/common) since upstream
 * c0fe7b1 "Update to new Toasts API": Discord's own toast function, handed
 * { text, variant: "default" | "success" | "critical", position?: "top" |
 * "bottom", duration? }. Strict on purpose: the old string form
 * showToast(text, "failure"), an old variant name ("failure", "message"), or
 * an unknown field is recorded in badToastCalls and throws, the way a shape
 * mismatch crashed Discord's toast on 2026-10-13.
 */
export function showToast(...args: unknown[]): void {
    if (toastThrows !== null) throw toastThrows;
    const data = args[0] as Record<string, unknown> | null;
    const valid = args.length === 1
        && typeof data === "object" && data !== null
        && typeof data.text === "string"
        && TOAST_VARIANTS.includes(data.variant as string)
        && (data.position === undefined || data.position === "top" || data.position === "bottom")
        && (data.duration === undefined || typeof data.duration === "number")
        && Object.keys(data).every(k => TOAST_KEYS.includes(k));
    if (!valid) {
        badToastCalls.push(args);
        throw new TypeError("showToast: not a ToastData object");
    }
    const { text, variant, position, duration } = data as unknown as StubToast;
    shownToasts.push({
        id: `toast-${++toastSeq}`, text, variant,
        ...(position !== undefined ? { position } : {}),
        ...(duration !== undefined ? { duration } : {})
    });
}

/* ---------------------------------------------------------------- Modals -- */

/**
 * Vencord's `Modal` + `openModal` (@webpack/common). `openModal` records the
 * render function, so a test can render the modal with fake props and press
 * one of its actions.
 */
export const Modal = "Modal";
export const openedModals: ((props: { transitionState: number; onClose: () => void }) => any)[] = [];
/** The options each modal was opened with (Discord's ModalOptions: onCloseCallback runs however it closes). */
export const openedModalOptions: ({ onCloseCallback?: () => void } | undefined)[] = [];
let openModalFails = false;
/** Discord's openModal throws (a Discord update broke it): every Subline window then cannot open. */
export function __stubOpenModalFails(fails = true): void {
    openModalFails = fails;
}
export function openModal(render: (props: { transitionState: number; onClose: () => void }) => any, options?: { onCloseCallback?: () => void }): string {
    if (openModalFails) throw new Error("openModal is broken");
    openedModals.push(render);
    openedModalOptions.push(options);
    return `modal-${openedModals.length}`;
}
/** The reader closed modal `index` (its X, Escape, a click outside): Discord runs its onCloseCallback. */
export function __userClosesModal(index: number): void {
    openedModalOptions[index]?.onCloseCallback?.();
}
/**
 * Vencord's `OAuth2AuthorizeModal` (@webpack/common): a lazy component, as
 * Vencord's waitForComponent makes it. A test renders the opened modal and
 * calls its `callback` prop as Discord would. `$$vencordGetWrappedComponent`
 * answers null when Vencord's find did not match (__stubOAuthModalMissing).
 */
let oauthModalFound = true;
export const OAuth2AuthorizeModal = Object.assign(function OAuth2AuthorizeModal() { return null; }, {
    $$vencordGetWrappedComponent: (): unknown => oauthModalFound ? OAuth2AuthorizeModal : null
});
/** Vencord could not find Discord's Authorize window (a Discord update changed it). */
export function __stubOAuthModalMissing(missing = true): void {
    oauthModalFound = !missing;
}

/** Keys passed to closeModal, in order (Discord's closeModal(key)). */
export const closedModals: string[] = [];
export function closeModal(key: string): void {
    closedModals.push(key);
}

/* ------------------------------------------------------------- UserStore -- */

/** The signed-in account. A test switches accounts with __stubSetCurrentUser. */
export let stubCurrentUser: { id: string; username?: string; } | undefined = { id: "me", username: "me" };

export function __stubSetCurrentUser(user: { id: string; username?: string; } | undefined): void {
    stubCurrentUser = user;
}

/** userId -> display fields, so a test can drive `<@id>` mention resolution. */
export const stubUsers = new Map<string, { username?: string; globalName?: string | null }>();

export function __stubSetUser(id: string, fields: { username?: string; globalName?: string | null }): void {
    stubUsers.set(id, fields);
}

export const UserStore = {
    getCurrentUser: () => stubCurrentUser,
    getUser: (id: string) => stubUsers.get(id)
};

/* ----------------------------------------------------- GuildMemberStore -- */

/** `${guildId}:${userId}` -> nickname, for `<@id>` resolving to a guild nick. */
export const stubNicks = new Map<string, string>();

export function __stubSetNick(guildId: string, userId: string, nick: string): void {
    stubNicks.set(`${guildId}:${userId}`, nick);
}

export const GuildMemberStore = {
    getNick: (guildId: string, userId: string) => stubNicks.get(`${guildId}:${userId}`) ?? null
};

/* ------------------------------------------------------- GuildRoleStore -- */

/** `${guildId}:${roleId}` -> role, for `<@&id>` resolving to a role name. */
export const stubRoles = new Map<string, { name?: string }>();

export function __stubSetRole(guildId: string, roleId: string, name: string): void {
    stubRoles.set(`${guildId}:${roleId}`, { name });
}

export const GuildRoleStore = {
    getRole: (guildId: string, roleId: string) => stubRoles.get(`${guildId}:${roleId}`)
};

/* ---------------------------------------------------------- MessageStore -- */

/** channelId -> the messages `MessageStore.getMessages(id).toArray()` returns. */
export const stubMessages = new Map<string, unknown[]>();

/** `${channelId}:${messageId}` -> message, for `MessageStore.getMessage` (reply previews). */
export const stubMessageById = new Map<string, unknown>();

export const MessageStore = {
    getMessage(channelId: string, messageId: string) {
        return stubMessageById.get(`${channelId}:${messageId}`);
    },
    getMessages(channelId: string) {
        const arr = stubMessages.get(channelId);
        return arr ? { toArray: () => arr } : undefined;
    }
};

/* ---------------------------------------------------------- ChannelStore -- */

// Channels carry a guild_id; DMs and group DMs do not. The plugin relies on
// that distinction to keep globalAuto from translating private conversations,
// so the stub has to model it or that guard is untestable.
const dmChannels = new Set<string>();

/** channelId -> name, for `<#id>` mention resolution. Optional; absent = no name. */
const channelNames = new Map<string, string>();

export function __stubMarkAsDm(channelId: string): void {
    dmChannels.add(channelId);
}

export function __stubSetChannelName(channelId: string, name: string): void {
    channelNames.set(channelId, name);
}

/** Full channel records a test sets, returned as-is by getChannel. */
const stubChannels = new Map<string, unknown>();

export function __stubSetChannel(id: string, channel: unknown): void {
    stubChannels.set(id, channel);
}

export const ChannelStore = {
    getChannel: (id: string) => stubChannels.has(id) ? stubChannels.get(id) as any :
        dmChannels.has(id)
            ? { id, name: channelNames.get(id) }
            : { id, guild_id: "stub-guild", name: channelNames.get(id) }
};

/* -------------------------------------------------- SelectedChannelStore -- */

let selectedChannelId: string | null = null;

export function __stubSetSelectedChannel(id: string | null): void {
    selectedChannelId = id;
}

export const SelectedChannelStore = {
    getChannelId: () => selectedChannelId
};

/* --------------------------------------------------------- FluxDispatcher -- */

type Handler = (payload: any) => void;

const handlers = new Map<string, Set<Handler>>();
/** Discord's interceptors (run before every store handler; true cancels the action). */
const interceptors: Array<(action: any) => unknown> = [];
/** Test-side: a store handler of Discord's, run after the interceptors and before the subscribers (e.g. ReadStateStore acking). */
let storeHandler: ((event: string, payload: any) => void) | null = null;
export function __stubStoreHandler(fn: ((event: string, payload: any) => void) | null): void {
    storeHandler = fn;
}

export const FluxDispatcher = {
    _interceptors: interceptors,
    addInterceptor(fn: (action: any) => unknown): void {
        interceptors.push(fn);
    },
    subscribe(event: string, fn: Handler): void {
        let s = handlers.get(event);
        if (!s) handlers.set(event, s = new Set());
        s.add(fn);
    },
    unsubscribe(event: string, fn: Handler): void {
        handlers.get(event)?.delete(fn);
    },
    /** Test-side only: Discord's real dispatcher does far more than this. */
    dispatch(event: string, payload: unknown): void {
        for (const fn of interceptors) if (fn({ ...(payload as object), type: event })) return;
        storeHandler?.(event, payload);
        for (const fn of [...(handlers.get(event) ?? [])]) fn(payload);
    },
    /** True when the plugin is currently subscribed to `event`. */
    isSubscribed(event: string): boolean {
        return (handlers.get(event)?.size ?? 0) > 0;
    }
};

/* ----------------------------------------------------------- LocaleStore -- */

/** Mutable so a test can check the target-language default follows it. */
export const LocaleStore = { locale: "en-US" };

/* ---------------------------------------------------------------- Parser -- */

/** Discord's markdown parser, reduced to a marker a test can read. */
export const Parser = {
    parse: (text: string, _inline?: boolean, state?: { channelId?: string }) => [`<md:${text}|${state?.channelId ?? ""}>`]
};

/* ------------------------------------------ Presence / profile / events -- */

/** userId -> activities, for custom statuses. */
export const stubActivities = new Map<string, unknown[]>();
/** userId -> profile (bio). */
export const stubProfiles = new Map<string, { bio?: string }>();
/** guildId -> scheduled events. */
export const stubEvents = new Map<string, unknown[]>();

export const PresenceStore = {
    getActivities: (userId: string) => stubActivities.get(userId) ?? []
};

export const UserProfileStore = {
    getUserProfile: (userId: string) => stubProfiles.get(userId),
    getGuildMemberProfile: (_userId: string, _guildId?: string) => null
};

export const GuildScheduledEventStore = {
    getGuildScheduledEventsForGuild: (guildId: string) => stubEvents.get(guildId) ?? []
};


/* --------------------------------------------------------------- RestAPI -- */

/**
 * Vencord's `RestAPI` (@webpack/common): Discord's own HTTP client, signed in
 * as the user. Every call is recorded; `__stubRest` sets the answers. By
 * default Discord says this account never approved the app (authorized:
 * false), so nothing is linked by itself.
 */
export interface StubRestCall { method: "get" | "post"; url: string; query?: Record<string, unknown>; body?: Record<string, unknown>; }
export const restCalls: StubRestCall[] = [];
type RestHandler = (call: StubRestCall) => Promise<unknown>;
const defaultRest: RestHandler = async call => call.method === "get" ? { body: { authorized: false } } : Promise.reject(new Error("no POST expected"));
let restHandler: RestHandler = defaultRest;
export function __stubRest(handler: RestHandler): void {
    restHandler = handler;
}
const restCall = (method: "get" | "post") => (data: { url: string; query?: Record<string, unknown>; body?: Record<string, unknown>; }) => {
    const call: StubRestCall = { method, url: data.url, ...(data.query ? { query: data.query } : {}), ...(data.body ? { body: data.body } : {}) };
    restCalls.push(call);
    return restHandler(call);
};
export const RestAPI = { get: restCall("get"), post: restCall("post"), put: restCall("post"), patch: restCall("post"), del: restCall("post") };

/* ------------------------------------------------ ReadStateStore (0.2.15) -- */

/** Discord's unread state per channel, as the chat summary reads it (chatSummary.ts). */
export interface StubReadState { ack: string | null; count: number; unread: boolean; estimated?: boolean; }
export const stubReadStates = new Map<string, StubReadState>();
let readStateThrows = false;
export function __stubReadStateThrows(throws = true): void { readStateThrows = throws; }
export const ReadStateStore = {
    ackMessageId(channelId: string) { if (readStateThrows) throw new Error("ReadStateStore changed"); return stubReadStates.get(channelId)?.ack ?? null; },
    getUnreadCount(channelId: string) { if (readStateThrows) throw new Error("ReadStateStore changed"); return stubReadStates.get(channelId)?.count ?? 0; },
    hasUnread(channelId: string) { if (readStateThrows) throw new Error("ReadStateStore changed"); return stubReadStates.get(channelId)?.unread ?? false; },
    isEstimated(channelId: string) { if (readStateThrows) throw new Error("ReadStateStore changed"); return stubReadStates.get(channelId)?.estimated ?? false; }
};

/* ---------------------------------------------- NavigationRouter (0.2.15) -- */

export const navigations: string[] = [];
export const NavigationRouter = { transitionTo(path: string) { navigations.push(path); } };

/* ------------------------------------------------------------------------- */

export function __resetWebpackCommon(): void {
    stubReadStates.clear();
    readStateThrows = false;
    navigations.length = 0;
    stubDrafts.clear();
    stubChannels.clear();
    stubMessageById.clear();
    stubActivities.clear();
    stubProfiles.clear();
    stubEvents.clear();
    dmChannels.clear();
    channelNames.clear();
    stubUsers.clear();
    stubNicks.clear();
    stubRoles.clear();
    selectedChannelId = null;
    shownToasts.length = 0;
    toastThrows = null;
    tooltipRendersText = false;
    tooltipThrows = false;
    openModalFails = false;
    openedModals.length = 0;
    openedModalOptions.length = 0;
    closedModals.length = 0;
    oauthModalFound = true;
    restCalls.length = 0;
    restHandler = defaultRest;
    stubMessages.clear();
    handlers.clear();
    interceptors.length = 0;
    storeHandler = null;
    LocaleStore.locale = "en-US";
    stubCurrentUser = { id: "me", username: "me" };
    componentDispatches.length = 0;
    componentDispatchThrows = false;
    sentMessages.length = 0;
    sendMessageThrows = false;
}

/* ------------------------------------------------------------------ Menu -- */

/** Discord's context-menu parts (@webpack/common Menu), as inspectable tags. */
export const Menu = {
    MenuItem: "MenuItem",
    MenuGroup: "MenuGroup",
    MenuSeparator: "MenuSeparator"
};

/* --------------------------------------------------------- MessageActions -- */

/** Every message the plugin sent itself (Discord's MessageActions.sendMessage), in order. */
export const sentMessages: { channelId: string; message: any; wait: unknown; options: any; }[] = [];
let sendMessageThrows = false;
export function __stubSendMessageThrows(throws = true): void {
    sendMessageThrows = throws;
}
export const MessageActions = {
    sendMessage(channelId: string, message: unknown, wait: unknown, options: unknown): Promise<unknown> {
        if (sendMessageThrows) throw new Error("sendMessage changed");
        sentMessages.push({ channelId, message, wait, options });
        return Promise.resolve({ ok: true });
    }
};

/* ---------------------------------------------------------------- ReactDOM -- */

/** createPortal as an inspectable tag: the portal's child stays in the tree. */
export const ReactDOM = {
    createPortal(node: unknown, container: unknown) {
        return { type: "portal", props: { container }, children: [node] };
    }
};

/* ------------------------------------------------------------ DraftStore -- */

/** Discord's drafts (the text kept per channel box), by channel. */
export const stubDrafts = new Map<string, string>();
export const DraftStore = {
    getDraft(channelId: string, _type: number): string {
        return stubDrafts.get(channelId) ?? "";
    }
};

/* ---------------------------------------------------- ComponentDispatch -- */

/** Every event sent to the message box (Discord's ComponentDispatch), in order. */
export const componentDispatches: { event: string; payload?: unknown; }[] = [];
let componentDispatchThrows = false;
export function __stubComponentDispatchThrows(throws = true): void {
    componentDispatchThrows = throws;
}
export const ComponentDispatch = {
    dispatchToLastSubscribed(event: string, payload?: unknown): void {
        if (componentDispatchThrows) throw new Error("ComponentDispatch changed");
        componentDispatches.push(payload === undefined ? { event } : { event, payload });
    }
};
