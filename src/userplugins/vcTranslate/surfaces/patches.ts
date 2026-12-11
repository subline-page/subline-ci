/**
 * The webpack patches that put surface translations where Discord shows the
 * text. Every one was checked against Discord's current public web bundle
 * (fetched from discord.com/app, no login) before it was written here: each
 * `find` hits exactly one module and each `match` matches exactly once in it
 * (the two onboarding prompt headings are one global match, two sites).
 *
 * FAIL SAFE BY CONSTRUCTION. No patch is grouped, so each replacement stands
 * alone: if Discord moves one piece of code, Vencord logs one "had no effect"
 * warning for that replacement and every other surface keeps working. Every
 * inserted call is a `$self` method that returns Discord's own value
 * UNCHANGED (the same child, or null where a child is appended) when the
 * install is not paid, when the text is not in a server, when the input is
 * not what it expects, or when anything throws. Each one is crash-guarded
 * (surfaces/guard.tsx): any throw, and the owner's off switch for its
 * feature, give Discord its own value, and tests/patchGuards.test.ts fails
 * when a replacement calls a handler that is not guarded.
 *
 * Plain data, so tests and the bundle check can import it without Discord.
 */

export interface SurfacePatch {
    /** What this patch is for, for the report and the tests. */
    surface: string;
    /** Where the find/match came from. */
    source: string;
    find: string;
    replacement: Array<{ match: RegExp; replace: string; }>;
}

/**
 * The replacements that insert code with no $self handler, by their exact
 * text. Each one was reviewed as unable to throw (HOVER_CUSTOM_STATUS: `$5` is
 * the outer component's rest props object, always an object). A new one fails
 * tests/patchGuards.test.ts until it is reviewed and listed here.
 */
export const INLINE_REPLACEMENTS: readonly string[] = [
    "if($5.sublineSelf=$2,$5.sublineUser=$3?.id,$4){"
];

const PARSER_FN = String.raw`function\(\)\{[^{}]*\}`;
const PARSER_ARROW = String.raw`\(\i,\i,\i,\i\)=>\i\(\)\(\i,\i,\{[^{}]*\},\i\)`;

export const SURFACE_PATCHES: SurfacePatch[] = [
    {
        surface: "channel topic (header: translated in place; topic popout and welcome header: line), voice channel status (in place), server rules (line), forum guidelines (line)",
        source: "Discord's markup parser module, the object Vencord exposes as `Parser` (webpack/common, findByProps(\"parseTopic\"))",
        find: "parseVoiceChannelStatus:function",
        replacement: [
            {
                match: new RegExp(String.raw`(?<=parseTopic:)(${PARSER_ARROW})(?=,parseTruncatedTopic:)`),
                replace: "$self.wrapParser(\"topic\",$1)"
            },
            {
                match: new RegExp(String.raw`(?<=parseTruncatedTopic:)(${PARSER_ARROW})(?=,parseVoiceChannelStatus:)`),
                replace: "$self.wrapParser(\"topic-truncated\",$1)"
            },
            {
                match: new RegExp(String.raw`(?<=parseVoiceChannelStatus:)(${PARSER_FN})`),
                replace: "$self.wrapParser(\"voice-status\",$1)"
            },
            {
                match: new RegExp(String.raw`(?<=parseGuildVerificationFormRule:)(${PARSER_FN})`),
                replace: "$self.wrapParser(\"rule\",$1)"
            },
            {
                match: new RegExp(String.raw`(?<=parseForumPostGuidelines:)(${PARSER_FN})`),
                replace: "$self.wrapParser(\"guidelines\",$1)"
            }
        ]
    },
    {
        surface: "scheduled event description (line)",
        source: "Discord's guild event description parser (reactParserFor over Parser.guildEventRules)",
        find: "guildEventLocationRules,link:",
        replacement: [{
            match: /(?<=\i=)(\i\.\i\.reactParserFor\(\{\.\.\.\i,link:\i,channelMention:\i\}\))/,
            replace: "$self.wrapParser(\"event\",$1)"
        }]
    },
    {
        surface: "stage topic in the channel list (in place), thread titles in the channel list (in place)",
        source: "find from Equicord src/equicordplugins/dragify/index.tsx (\"__invalid_threadMainContent\"); matches written against the current bundle",
        find: "__invalid_threadMainContent",
        replacement: [
            {
                // The stage row's subtitle: the props of Discord's own
                // OverflowTooltip, exactly { children } for anyone not paid.
                // Canary 650021 (2026-10-24) added a disableTooltips argument
                // and a shouldShow prop; both forms match, shouldShow is kept.
                match: /(renderSubtitle=(?:\(\)|\i)=>\{let(?: |\{disableTooltips:\i\}=\i,)(\i)=this\.props\.stageInstance\?\.topic;return null==\2\?null:\(0,\i\.jsx\)\(\i\.\i,\{(?:shouldShow:!\i,)?)children:\2\}/,
                replace: "$1...$self.stageTopicProps($2,this.props.channel)}"
            },
            {
                // The thread row's name: the props of Discord's own
                // OverflowTooltip, exactly { children } for anyone not paid.
                // PTB 661871 / Canary 661900 (2026-11-03) renamed text-* variants to body-*; both match.
                match: /(__invalid_threadMainContent\),children:\[\(0,\i\.jsx\)\(\i\.\i,\{variant:"(?:text|body)-sm\/medium",color:"none",className:\i\.\i,children:\(0,\i\.jsx\)\(\i\.\i,\{"aria-hidden":!0,)children:(\i)\}/,
                replace: "$1...$self.threadTitleProps($2,arguments[0]?.thread)}"
            }
        ]
    },
    {
        surface: "forum post card title (in place)",
        source: "written against the current bundle (the forum post card)",
        find: "postTitleRef:",
        replacement: [{
            match: /(?<=\("span",\{ref:\i,children:\[)(\i)(?=,\i&&\(0,\i\.jsx\)\("span")/,
            replace: "$self.forumTitleChildren($1,arguments[0]?.channel)"
        }]
    },
    {
        surface: "forum tag names (in place, in every tag pill)",
        source: "written against the current bundle (the forum tag pill)",
        find: "forum-tag-",
        replacement: [{
            match: /(lineClamp:1,color:"currentColor",children:)(\i)(?=\}\)\]\}\),\i=\{key:\i\.id)/,
            replace: "$1$self.forumTagChildren($2)"
        }]
    },
    {
        surface: "custom status in the member list and DM list (in place)",
        source: "written against the current bundle (Discord's ActivityStatus, the custom status text)",
        find: "location:\"CustomStatusVoiceDare\"",
        replacement: [{
            match: /(?<=let \i=\i&&)(\(null!=\i\?` \$\{(\i)\}`:\2\))/,
            replace: "$self.statusTextChildren($1,$2)"
        }]
    },
    {
        surface: "profile bio in the About Me section (popout, DM side profile redesign): translated in place, with a toggle",
        source: "written against the current bundle (the About Me section: its measuring div wraps the bio renderer, so the \"View full bio\" check counts the translation and the toggle)",
        find: "getBoundingClientRect().height>57.75",
        replacement: [{
            // Discord 2026-10 added `guildId:<context>?.guildId` before
            // userBio; the optional group matches the old and the new shape.
            match: /(\(0,\i\.jsx\)\(\i\.A,\{userId:\i,(?:guildId:[^,{}()]+,)?userBio:(\i),setLineClamp:!1,textColor:"text-strong",animateOnHoverOrFocusOnly:\i,isHoveringOrFocusing:\i\}\))/,
            replace: "$self.bioInPlace($1,$2)"
        }]
    },
    {
        surface: "server question (onboarding): the question's line under it; a drop-down's options as \"original ≈ translation\" lines there too, and option cards' options when the card patch below does not apply",
        source: "written against the current bundle (the onboarding flow)",
        find: "gotoNextPrompt:",
        replacement: [{
            match: /(\(0,\i\.jsx\)\(\i\.\i,\{className:\i\.\i,variant:"heading-xl\/semibold",color:"text-strong",id:\i,children:(\i)\.title\}\))/g,
            replace: "$self.onboardingHeading($1,$2)"
        }]
    },
    {
        surface: "custom status in the profile header: the translation IN PLACE of the status text, with a toggle at its end",
        source: "written against the current bundle (the profile custom status bubble). The status text element is built once and rendered in every copy (the hidden reference, the clamped and the full measuring copies, and the visible animated one), so Discord's own 2-line clamp, chevron and expand work on the translation",
        find: "action:\"HOVER_CUSTOM_STATUS\"",
        replacement: [
            {
                // The status text: `null!=r?<Text …>{r}</Text>:null`, then the
                // placeholder. arguments[0] is the bubble's props (its
                // forwardRef body): who it belongs to rides on them (below).
                // PTB 661871 / Canary 661900 (2026-11-03) renamed text-* variants to body-*; both match.
                match: /(\i=null!=(\i)\?\(0,\i\.jsx\)\(\i\.\i,\{variant:"(?:text|body)-sm\/normal",className:\i\.\i,children:)\2\}\):null,(?=\i=void 0!==)/,
                replace: "$1$self.statusBubbleText($2,arguments[0])}):null,"
            },
            {
                // The bubble measures its copies once per change of its own
                // inputs. This adds "a translation landed or a toggle flipped"
                // to them, so the clamp and the chevron follow what is shown.
                match: /(maxHeight:`\$\{\i\?Math\.min\(\i\.current,\i\):\i\}px`\}\)\},\[\i,\i,\i,\i,\i,\i,\i)\]/,
                replace: "$1,$self.useSurfaceVersion()]"
            },
            {
                // The outer component knows whose status this is and whether
                // it is the reader's own (the live preview while typing one is
                // always theirs). Its rest props reach the bubble in every
                // branch, so both ride along on them: own status and own
                // typing are never translated, and a toggle is per user.
                match: /(?<=(\i)=!(\i)&&!(\i)\.bot&&!\i;)if\((\i)\)\{(?=let \i=null!=\i&&""!==\i\?\i:null;return\(0,\i\.jsx\)\(\i\.\i,\{value:\i,children:\(0,\i\.jsx\)\(\i,\{emoji:\i\?\?null,text:\i,statusLabel:\i,placeholderText:\i,ref:\i,\.\.\.(\i)\}\))/,
                replace: "if($5.sublineSelf=$2,$5.sublineUser=$3?.id,$4){"
            }
        ]
    },
    {
        surface: "reply bar: the quoted line, translated in place",
        source: "find from Vencord src/plugins/replyTimestamp/index.tsx; match written against the current bundle",
        find: "#{intl::REPLY_QUOTE_MESSAGE_NOT_LOADED}",
        replacement: [{
            match: /(?<=\(0,\i\.jsx\)\(\i\.R,\{children:)(\i)(?=\?\?\(0,\i\.jsx\)\("span",\{className:\i\.\i,children:\i\}\))/,
            replace: "$self.replyQuoteChildren($1,arguments[0])"
        }]
    },
    {
        surface: "profile bio in the full profile (modal): translated in place, with a toggle",
        source: "written against the current bundle (UserProfileModalV2 renders the bio renderer directly, not the About Me wrapper the popout uses)",
        // PTB 679963 / Canary 679961 moved the bio section out of the friendsSinceDate
        // module into one of its own; this text sits in both (Stable unchanged).
        find: "user_profile_modal_edit",
        replacement: [{
            match: /(?<=hideHeading:!\i,headingIcon:\i,children:\i\?\(0,\i\.jsx\)\(\i,\{displayProfile:\i,className:\i\.\i\}\):)(\(0,\i\.jsx\)\(\i\.\i,\{userBio:(\i),(?:guildId:[^,{}()]+,)?setLineClamp:!1\}\))/,
            // Discord 2026-10 added `guildId:<context>?.guildId` after userBio;
            // the optional group above matches the old and the new shape.
            // The renderer here carries no userId: the profile's own does.
            replace: "$self.bioInPlace($1,$2,arguments[0]?.displayProfile?.userId)"
        }]
    },
    {
        surface: "profile bio in the DM side profile (non-redesign layout): translated in place, with a toggle, both About Me sites",
        source: "written against the current bundle (the DM side panel module; its redesign branch uses the About Me wrapper and is covered by the popout patch)",
        // Canary 676152 (2026-11-17) removed this layout and this find: both
        // bios there go through the About Me wrapper (the popout patch). The
        // check passes that only with proof (scripts/checkPatches.mjs
        // GONE_SPOTS). Remove this patch once Stable has the change too.
        find: "DMSidePanelWishlistItemCard",
        replacement: [
            {
                match: /(?<=headingColor:"text-strong",children:)(\(0,\i\.jsx\)\(\i\.A,\{userBio:(\i\?\.bio),userId:\i\.id,animateOnHoverOrFocusOnly:!0,isHoveringOrFocusing:\i\}\))/,
                replace: "$self.bioInPlace($1,$2)"
            },
            {
                match: /(?<=headingColor:"text-strong",children:)(\(0,\i\.jsx\)\(\i\.A,\{userId:\i\.id,userBio:(\i\.bio),isHoveringOrFocusing:\i,animateOnHoverOrFocusOnly:!0\}\))/,
                replace: "$self.bioInPlace($1,$2)"
            }
        ]
    },
    {
        surface: "profile bio in the minimal user popout: translated in place, with a toggle",
        source: "written against the current bundle (a popout variant that renders the bio renderer directly)",
        find: "setLineClamp:!1,textColor:\"text-strong\"}",
        replacement: [{
            match: /(\(0,\i\.jsx\)\(\i\.E,\{userId:\i\.id,userBio:(\i\?\.bio),setLineClamp:!1,textColor:"text-strong"\}\))/,
            replace: "$self.bioInPlace($1,$2)"
        }]
    },

    /*
     * NAMES AND PRONOUNS (0.2.8). Only where the reader is READING (a
     * message's author, an @mention, the profile card), never where they are
     * PICKING someone (the member list, the DM list, a voice channel: owner
     * decision 2026-10-16). One patch per place, so one that stops matching
     * never takes another place's names with it. Each wraps exactly
     * one complete expression of Discord's (balanced, so a replacement that
     * no longer matches leaves Discord's code as it was, never half-patched),
     * and every method hands that expression back unchanged unless the name
     * gets a hover (see index.tsx nameHover). All were checked against
     * Discord's current public web bundle on 2026-10-14: each find in exactly
     * one module, each match exactly once, the patched module still parses,
     * and every `arguments[0]` is the props of the named component (not an
     * arrow function's).
     */
    {
        surface: "names: the message author's name, and the replied-to author's name in a reply preview (Discord renders both with one username component): hover",
        source: "find from Vencord src/plugins/showMeYourName/index.tsx ('=\"SYSTEM_TAG\"'); matches written against the current bundle. Two branches (with and without display name styles), one replacement each",
        find: "=\"SYSTEM_TAG\"",
        replacement: [
            {
                // The styled branch: Discord's display-name-styles element.
                match: /(\(0,\i\.jsx\)\(\i\.\i,\{userName:\i,displayNameStyles:\i,effectDisplayType:[^{}]*\}\))(?=:\i,"data-text":\i\+(\i),)/,
                replace: "$self.messageAuthorName($1,$2,arguments[0])"
            },
            {
                // The plain branch: the name string itself.
                match: /(?<=\):)(\i)(?=,"data-text":\i\+(\i),)/,
                replace: "$self.messageAuthorName($1,$2,arguments[0])"
            }
        ]
    },
    {
        surface: "names: @mentions in messages (and in reply previews): hover",
        source: "find from Vencord src/plugins/mentionAvatars/index.tsx ('.USER_MENTION)'); match written against the current bundle",
        find: ".USER_MENTION)",
        replacement: [{
            // `@${nickname ?? name}`, and the mentioned user from the null check above it.
            match: /(?<=if\(null==(\i)\)return.{0,160}?onContextMenu:\i,\.\.\.\i,children:)(`@\$\{(\i\?\?\i)\}`)/,
            replace: "$self.mentionName($2,$3,$1)"
        }]
    },
    {
        surface: "names and pronouns: the profile card (popout, full profile, DM side profile): a small grey line under the name and the pronouns",
        source: "Discord build 637268 (2026-10-15): the profile's name block, the display name row then the username and pronouns row, which this appends after. Anchored on onClickDisplayName: because Discord moved location:\"UserProfileUserInfo\" into the inner row's own module in that build",
        find: "onClickDisplayName:",
        replacement: [{
            // Props between onClickUsername and trailing may grow: Canary
            // added onCreateTag:E there on 2026-10-15 (Stable and PTB not
            // yet). [^{}()]*? keeps the match inside this one props object,
            // so one anchor fits all three channels.
            match: /(\(0,\i\.jsx\)\(\i,\{user:\i,usernameIcon:\i,pronouns:\i,primaryGuild:\i,contextGuildId:\i,onClickUsername:\i,[^{}()]*?trailing:\i\}\))\]/,
            replace: "$1,$self.profileNameLine(arguments[0])]"
        }]
    },

    /*
     * SERVER QUESTIONS (0.2.9). The question's own line stays under the
     * heading (the onboarding patch above); each option's lines go inside its
     * own card, under its title and description, so a line sits next to the
     * text it translates. When this patch does not apply, the heading shows
     * every option again, each with its original (index.tsx OnboardingLines).
     */
    {
        surface: "server question option cards: each option's lines inside its own card, under its title and description",
        source: "Discord build 2026-10-20 (public web bundle): the onboarding option card, the only module with this find, rendered once per option by the option cards question",
        find: "\"translateX(0)\":\"translateX(8px)\"",
        replacement: [{
            // The card's text column: [title, description or null]. One child
            // is appended; the option record is the one the title reads.
            // PTB 661871 / Canary 661900 (2026-11-03) renamed text-* variants to body-*; both match.
            match: /(\(0,\i\.jsx\)\(\i\.\i,\{variant:"(?:text|body)-md\/medium",color:"text-strong",children:(\i)\.title\}\),\2\.description\.length>0\?\(0,\i\.jsx\)\(\i\.\i,\{variant:"(?:text|body)-xs\/normal",color:"text-default",children:\2\.description\}\):null)\]/,
            replace: "$1,$self.onboardingOptionLines($2)]"
        }]
    },

    /*
     * CHAT SUMMARY (0.2.15). The button goes INSIDE Discord's blue "N new
     * messages since …" bar at the top of the chat, between its text and Mark
     * As Read, where the reader sees it without scrolling. When this patch
     * does not apply (or Discord draws its other bar), the button sits next to
     * ✦ in the message box instead (summaryUi.tsx SummaryChip).
     */
    {
        surface: "chat summary: \"✦ Summarize N new messages\" inside Discord's new messages bar",
        source: "Discord build 2026-12-03 (public web bundle): the new messages bar (NewMessagesBar), the only module with this find; its props are { content, channelId }",
        find: "NewMessagesBarJumpToNewMessages_",
        replacement: [{
            // The bar's children: [the jump button (the text), the Mark As
            // Read part]. One child goes between them; arguments[0] is the
            // bar's own props (a function component, not an arrow).
            match: /("aria-describedby":\i,children:\(0,\i\.jsxs?\)\("span",\{id:\i,className:\i\.\i,children:\i\}\)\}\)\}\),)(?=\(0,\i\.jsxs?\)\("div",\{className:\i\.\i,children:\(0,\i\.jsxs?\)\(\i\.\i,\{offset:4)/,
            replace: "$1$self.newMessagesBarSummary(arguments[0]),"
        }]
    },

    /*
     * CHAT SUMMARY PANEL (0.2.15 rework). The summary drops down at the top
     * of the chat, under Discord's blue bar. It is a child of the chat's
     * messages wrapper (position: relative), the same parent the blue bar is
     * drawn in, NOT of the bar: Discord removes the bar when it marks the
     * channel read or the reader scrolls to the bottom, and the panel stays.
     * When this patch does not apply, the panel opens above the message box
     * instead (summaryUi.tsx SummaryPopout).
     */
    {
        surface: "chat summary: the panel under Discord's new messages bar, at the top of the chat",
        source: "Discord build 2026-12-03 (public web bundle): the chat's messages list (module 730276), the only module with this find; the wrapper's children are [the new messages bar or nothing, the scroller]",
        find: "jumpToPresentBar:",
        replacement: [{
            // children:[null==<warning banner>&&<new messages bar>, <scroller with {channel}>]
            // One child goes after the bar; the channel is the scroller's.
            match: /(children:\[null==\i&&\i,)(?=\(0,\i\.jsxs?\)\(\i,\{channel:(\i),scrollManager:\i,children:\[\(0,\i\.jsx\)\(\i,\{ref:)/,
            replace: "$1$self.chatSummaryPanel($2),"
        }]
    }
];
