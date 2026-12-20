package main

// Bot commands in A-chat and Telegram: the chat that gets the alerts can also ask
// for the server's state and, when allowed, restart things.
//
// One bot may serve many servers, and there is no central program: the daemon of
// every server reads the same updates (they stay in the bot API for a while, see
// poll) and answers only what is meant for it. Buttons carry the key of the server
// they are for; a message for nobody in particular is answered by one server.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// botPeer is a server that shares the bot.
type botPeer struct {
	K string `json:"k"` // short key, goes into button data
	N string `json:"n"` // name shown on buttons
}

// botMember is a person with access of their own: in a private chat with the bot and
// in the connected group.
type botMember struct {
	ID   int64  `json:"id"`
	Name string `json:"name,omitempty"`
	Role string `json:"role"` // read | control
	// Keys of the servers they see; empty = all.
	Servers []string `json:"servers,omitempty"`
	// Also gets the alerts in the private chat.
	Alerts bool `json:"alerts,omitempty"`
}

func (m botMember) sees(key string) bool {
	if len(m.Servers) == 0 {
		return true
	}
	for _, k := range m.Servers {
		if k == key {
			return true
		}
	}
	return false
}

func (c channel) member(id int64) (botMember, bool) {
	for _, m := range c.Members {
		if m.ID == id {
			return m, true
		}
	}
	return botMember{}, false
}

// forMember: the channel as one person sees it in the private chat with the bot;
// false = not theirs (any more), or this server isn't shown to them.
func (c channel) forMember(id int64) (channel, bool) {
	m, ok := c.member(id)
	if !ok || !m.sees(c.Self) {
		return c, false
	}
	c.Chat, c.Thread = fmt.Sprint(id), 0
	if m.Role != "control" && c.Bot == "control" {
		c.Bot = "read"
	}
	var peers []botPeer
	for _, p := range c.Peers {
		if m.sees(p.K) {
			peers = append(peers, p)
		}
	}
	c.Peers = peers
	return c, true
}

// alertMembers: people who get the alerts besides the chat.
func (c channel) alertMembers() []int64 {
	var out []int64
	for _, m := range c.Members {
		if m.Alerts && m.sees(c.Self) && fmt.Sprint(m.ID) != c.Chat {
			out = append(out, m.ID)
		}
	}
	return out
}

const (
	maxPeers   = 200
	maxMembers = 100
	soloKey    = "me"
	// A shared update is confirmed (and gone for everyone) this long after it was
	// first seen: the other servers must get it too.
	sharedKeep = 90 * time.Second
	// The same command again within this time: the server that should have answered
	// may be down, so the next one answers.
	repeatWindow = time.Minute
)

var rePeerKey = regexp.MustCompile(`^[a-z0-9]{1,8}$`)

func (c channel) isBot() bool { return c.Kind == "achat" || c.Kind == "telegram" }

// normalizeBot copies and checks the bot part of a channel.
func (c channel) normalizeBot(n *channel) error {
	if c.Bot != "read" && c.Bot != "control" {
		return nil
	}
	if strings.HasPrefix(strings.ToLower(n.URL), "http://") && !localURL(n.URL) {
		return badArgs("%s", T("Команды бота работают только по https://", "Bot commands need https://"))
	}
	if len(c.Peers) > maxPeers {
		return badArgs(T("Не больше %d серверов на одного бота", "At most %d servers per bot"), maxPeers)
	}
	n.Bot, n.Rev = c.Bot, c.Rev
	self := false
	seen := map[string]bool{}
	for _, p := range c.Peers {
		p.N = strings.TrimSpace(cutRunes(strings.TrimSpace(p.N), 40))
		if !rePeerKey.MatchString(p.K) || seen[p.K] || p.N == "" {
			return badArgs("%s", T("Некорректный список серверов бота", "Invalid list of the bot's servers"))
		}
		seen[p.K] = true
		self = self || p.K == c.Self
		n.Peers = append(n.Peers, p)
	}
	if self {
		n.Self = c.Self
	} else if len(n.Peers) > 0 {
		return badArgs("%s", T("Этого сервера нет в списке серверов бота", "This server isn't in the bot's server list"))
	}
	if len(c.Members) > maxMembers {
		return badArgs(T("Не больше %d человек", "At most %d people"), maxMembers)
	}
	for _, m := range c.Members {
		if _, dup := n.member(m.ID); dup || m.ID <= 0 {
			return badArgs("%s", T("Некорректный список людей бота", "Invalid list of the bot's people"))
		}
		m.Name = cutRunes(strings.TrimSpace(m.Name), 60)
		if m.Role != "control" {
			m.Role = "read"
		}
		n.Members = append(n.Members, m)
	}
	return nil
}

func localURL(s string) bool {
	h := strings.TrimPrefix(strings.ToLower(s), "http://")
	h = strings.FieldsFunc(h+"/", func(r rune) bool { return r == ':' || r == '/' })[0]
	return h == "localhost" || h == "127.0.0.1"
}

// botKey: this server's key in button data.
func (c channel) botKey() string {
	if c.Self == "" {
		return soloKey
	}
	return c.Self
}

// tokenKey names a bot without its token.
func (c channel) tokenKey() string {
	h := sha256.Sum256([]byte(c.Kind + "|" + c.URL + "|" + c.Token))
	return hex.EncodeToString(h[:8])
}

// botClient waits longer than channelClient: long polling holds the answer.
var botClient = &http.Client{
	Timeout:       45 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (c channel) botCall(method string, p any) ([]byte, error) {
	raw, err := postJSON(botClient, c.botURL(method), p, "", "")
	if err != nil && strings.HasPrefix(err.Error(), "HTTP 429") {
		var r struct {
			Parameters struct {
				RetryAfter int `json:"retry_after"`
			} `json:"parameters"`
		}
		_ = json.Unmarshal(raw, &r)
		wait := r.Parameters.RetryAfter
		if wait < 1 || wait > 30 {
			return raw, err
		}
		time.Sleep(time.Duration(wait) * time.Second)
		raw, err = postJSON(botClient, c.botURL(method), p, "", "")
	}
	return raw, err
}

// ---------- updates ----------

type botChatInfo struct {
	ID       int64  `json:"id"`
	Type     string `json:"type"`
	Username string `json:"username"`
}

type botMessage struct {
	ID     int64       `json:"message_id"`
	Chat   botChatInfo `json:"chat"`
	From   *botFrom    `json:"from"`
	Text   string      `json:"text"`
	Thread int64       `json:"message_thread_id"`
}

type botFrom struct {
	ID int64 `json:"id"`
}

type botUpdate struct {
	ID       int64       `json:"update_id"`
	Message  *botMessage `json:"message"`
	Callback *struct {
		ID      string      `json:"id"`
		From    botFrom     `json:"from"`
		Message *botMessage `json:"message"`
		Data    string      `json:"data"`
		// Instead of Message: the button is under a message sent in inline mode.
		InlineID string `json:"inline_message_id"`
	} `json:"callback_query"`
	Inline *botInlineQuery `json:"inline_query"`
	Chosen *botChosen      `json:"chosen_inline_result"`
}

type botSession struct {
	chans []channel // same bot, maybe different chats
	me    string    // the bot's @name
	asked time.Time // when the name was last asked for
	// The owner switched inline mode on for the bot.
	inline  bool
	menuFor string // what the command menu was made for

	primed   bool // the updates waiting at the start were skipped
	next     int64
	seen     map[int64]time.Time
	lastSeen time.Time
	polite   time.Time // another program reads the same bot: no long polling until then

	mu      sync.Mutex
	repeats map[string]*botRepeat
	admins  map[string]time.Time
	sem     chan struct{}
	sync    bool // tests: handle in place
	// Chats connected by @name, as numbers: a name can pass to someone else.
	ids   map[string]int64
	asks  map[int64][]time.Time // recent commands of each person
	quota time.Time             // when the last such ask was made
}

type botRepeat struct {
	n  int
	at time.Time
}

func newBotSession() *botSession {
	return &botSession{
		seen: map[int64]time.Time{}, repeats: map[string]*botRepeat{}, admins: map[string]time.Time{},
		sem: make(chan struct{}, 4), ids: map[string]int64{}, asks: map[int64][]time.Time{},
	}
}

func (s *botSession) bot() channel { return s.chans[0] }

// peers: the longest list among the bot's channels on this server.
func (s *botSession) peers() []botPeer {
	var p []botPeer
	for _, c := range s.chans {
		if len(c.Peers) > len(p) {
			p = c.Peers
		}
	}
	return p
}

func (s *botSession) shared(now time.Time) bool { return len(s.peers()) > 1 || now.Before(s.polite) }

// interval between short polls of a shared bot. Telegram refuses parallel calls of
// one bot, so the more servers, the less often each asks; A-chat allows hundreds a second.
func (s *botSession) interval() time.Duration {
	n := time.Duration(len(s.peers()))
	d := 2*time.Second + n*20*time.Millisecond
	if s.bot().Kind == "telegram" {
		d = 2*time.Second + n*300*time.Millisecond
	}
	return d
}

// offset for a shared bot: everything up to the newest update that all had time to see.
func (s *botSession) sharedOffset(now time.Time) int64 {
	keep := sharedKeep
	if x := 4 * s.interval(); x > keep {
		keep = x
	}
	ids := make([]int64, 0, len(s.seen))
	for id := range s.seen {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		if now.Sub(s.seen[id]) < keep {
			break
		}
		s.next = id + 1
		delete(s.seen, id)
	}
	return s.next
}

// poll asks for updates once and handles the new ones.
func (s *botSession) poll(now time.Time) error {
	c := s.bot()
	// Asked again now and then: inline mode may be switched on meanwhile.
	if wait := now.Sub(s.asked); wait > 10*time.Minute || (s.me == "" && wait > time.Minute) {
		s.asked = now
		s.hello()
	}
	s.setMenu()
	// Telegram picks a new random update id after a week of silence.
	if s.next > 0 && now.Sub(s.lastSeen) > 6*24*time.Hour {
		s.next, s.lastSeen = 0, now
	}
	shared := s.shared(now)
	p := map[string]any{"limit": 100, "timeout": 0, "allowed_updates": []string{"message", "callback_query", "my_chat_member", "channel_post", "inline_query", "chosen_inline_result"}}
	if shared {
		s.sharedOffset(now)
	} else if s.primed {
		p["timeout"] = 25
	}
	if s.next > 0 {
		p["offset"] = s.next
	}
	raw, err := c.botCall("getUpdates", p)
	if err != nil {
		if busyErr(err) {
			s.polite = now.Add(10 * time.Minute)
		}
		return err
	}
	var r struct {
		Result []botUpdate `json:"result"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return err
	}
	if len(r.Result) > 0 {
		rememberChats(c, raw)
		s.lastSeen = now
	}
	for _, u := range r.Result {
		if _, old := s.seen[u.ID]; old {
			continue
		}
		if shared {
			s.seen[u.ID] = now
		} else {
			s.next = u.ID + 1
		}
		// What waited from before the start is old: a command must not run again
		// after a restart (above all the reboot that caused it).
		if s.primed {
			s.dispatch(u)
		}
	}
	s.primed = true
	return nil
}

// hello learns the bot's name and whether it has inline mode.
func (s *botSession) hello() {
	c := s.bot()
	raw, err := c.botCall("getMe", map[string]any{})
	if err != nil {
		return
	}
	var me struct {
		Result struct {
			Username string `json:"username"`
			Inline   bool   `json:"supports_inline_queries"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &me)
	s.mu.Lock()
	s.me, s.inline = me.Result.Username, me.Result.Inline
	s.mu.Unlock()
}

func (s *botSession) controlled() bool {
	for _, x := range s.chans {
		if x.Bot == "control" {
			return true
		}
	}
	return false
}

func (s *botSession) menuKey() string {
	return fmt.Sprint(s.bot().Lang, s.controlled(), len(s.peers()) > 1)
}

// setMenu fills the "/" menu with the commands that work now: again when control is
// switched on or off, or a second server joins.
func (s *botSession) setMenu() {
	c := s.bot()
	control, many, want := s.controlled(), len(s.peers()) > 1, s.menuKey()
	if s.me == "" || s.menuFor == want {
		return
	}
	s.menuFor = want
	if many && s.peers()[0].K != c.botKey() {
		return // one server is enough
	}
	_, _ = c.botCall("setMyCommands", map[string]any{"commands": botCommandMenu(parseLang(c.Lang), control, many)})
}

func (s *botSession) dispatch(u botUpdate) {
	run := func() {
		defer guard("команда бота")
		s.handle(u)
	}
	if !s.allowed(u.sender(), time.Now()) {
		return
	}
	if s.sync {
		run()
		return
	}
	// Busy with others: dropped, not queued, or a flood would pile up without end.
	select {
	case s.sem <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-s.sem }()
		run()
	}()
}

// sender: who sent an update; 0 when unknown.
func (u botUpdate) sender() int64 {
	switch {
	case u.Callback != nil:
		return u.Callback.From.ID
	case u.Inline != nil:
		return u.Inline.From.ID
	case u.Chosen != nil:
		return u.Chosen.From.ID
	case u.Message != nil && u.Message.From != nil:
		return u.Message.From.ID
	}
	return 0
}

const (
	askWindow = 10 * time.Second
	askLimit  = 6 // per person in askWindow; more is a flood, not someone tapping
)

// allowed: a person sending command after command is ignored for a while.
func (s *botSession) allowed(from int64, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.asks == nil {
		s.asks = map[int64][]time.Time{}
	}
	if len(s.asks) > 1000 {
		s.asks = map[int64][]time.Time{}
	}
	recent := s.asks[from][:0]
	for _, t := range s.asks[from] {
		if now.Sub(t) < askWindow {
			recent = append(recent, t)
		}
	}
	if len(recent) >= askLimit {
		s.asks[from] = recent
		return false
	}
	s.asks[from] = append(recent, now)
	return true
}

// chatID: the number of a connected chat. One given by @name is asked once: if the
// owner's group lets the name go, a stranger's new group with it is not ours.
func (s *botSession) chatID(c *channel) (int64, bool) {
	if !strings.HasPrefix(c.Chat, "@") {
		id, err := strconv.ParseInt(c.Chat, 10, 64)
		return id, err == nil
	}
	s.mu.Lock()
	id, ok := s.ids[c.Chat]
	s.mu.Unlock()
	if ok {
		return id, id != 0
	}
	raw, err := c.botCall("getChat", map[string]any{"chat_id": c.Chat})
	if err != nil {
		return 0, false // asked again next time
	}
	var r struct {
		Result struct {
			ID int64 `json:"id"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &r)
	s.mu.Lock()
	if s.ids == nil {
		s.ids = map[string]int64{}
	}
	s.ids[c.Chat] = r.Result.ID
	s.mu.Unlock()
	return r.Result.ID, r.Result.ID != 0
}

// How a person's right to change things is decided.
const (
	trustNo = iota
	trustYes
	trustAdmins // admins of the group
)

// channelFor: the connected channel a message came from, as this person may see it;
// nil = a stranger.
func (s *botSession) channelFor(m *botMessage, from int64) (*channel, int) {
	for i := range s.chans {
		c := &s.chans[i]
		same := c.Chat == fmt.Sprint(m.Chat.ID)
		if !same && strings.HasPrefix(c.Chat, "@") && m.Chat.Username != "" && strings.EqualFold(c.Chat[1:], m.Chat.Username) {
			id, ok := s.chatID(c)
			same = ok && id == m.Chat.ID
		}
		// Connected to one topic: the group's other topics are not ours.
		if !same || (c.Thread != 0 && c.Thread != m.Thread) {
			continue
		}
		switch {
		case from == 0:
			return c, trustNo // an anonymous admin can't be told from anyone else
		case m.Chat.Type == "private":
			if m.Chat.ID == from {
				return c, trustYes
			}
			return c, trustNo
		case len(c.Members) == 0:
			return c, trustAdmins
		}
		// The list says who may do what; everyone else in the group only looks.
		if p, ok := c.member(from); ok && p.Role == "control" && p.sees(c.Self) {
			return c, trustYes
		}
		return c, trustNo
	}
	if m.Chat.Type == "private" && m.Chat.ID == from {
		for _, c := range s.chans {
			if own, ok := c.forMember(from); ok {
				p, _ := c.member(from)
				if p.Role == "control" {
					return &own, trustYes
				}
				return &own, trustNo
			}
		}
	}
	return nil, trustNo
}

// knows: a person on the list whom this server isn't shown to.
func (s *botSession) knows(id int64) bool {
	for _, c := range s.chans {
		if _, ok := c.member(id); ok {
			return true
		}
	}
	return false
}

// groupAdmin asks the messenger whether a person runs the group or channel.
func (s *botSession) groupAdmin(c *channel, chat string, from int64) bool {
	key := fmt.Sprint(chat, "/", from)
	s.mu.Lock()
	ok := time.Since(s.admins[key]) < time.Minute
	s.mu.Unlock()
	if ok {
		return true
	}
	raw, err := c.botCall("getChatMember", map[string]any{"chat_id": chat, "user_id": from})
	if err != nil {
		return false
	}
	var r struct {
		Result struct {
			Status string `json:"status"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Result.Status != "creator" && r.Result.Status != "administrator" {
		return false
	}
	s.mu.Lock()
	s.admins[key] = time.Now()
	s.mu.Unlock()
	return true
}

// answers: is it this server's turn to answer a message meant for no server?
// The first one does; when the same is asked again soon, the next one.
func (s *botSession) answers(m *botMessage, peers []botPeer, self string, now time.Time) bool {
	if len(peers) < 2 {
		return true
	}
	key := fmt.Sprint(m.Chat.ID, "/", m.Thread, "/", strings.ToLower(strings.TrimSpace(m.Text)))
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.repeats[key]
	if r == nil || now.Sub(r.at) > repeatWindow {
		if len(s.repeats) > 200 {
			s.repeats = map[string]*botRepeat{}
		}
		r = &botRepeat{n: -1}
		s.repeats[key] = r
	}
	r.n++
	r.at = now
	return peers[r.n%len(peers)].K == self
}

// ---------- routing ----------

type botButton struct {
	Text string `json:"text"`
	Data string `json:"callback_data,omitempty"`
	// Opens the choice of a chat to send a view to (inline mode).
	Share *string `json:"switch_inline_query,omitempty"`
}

type botView struct {
	Text string
	Rows [][]botButton
	Keys map[string]any // the keyboard under the input field, instead of Rows
}

// botReq is one command or button, already matched to a connected chat.
type botReq struct {
	c       *channel
	lg      lang
	name    string // this server's name
	trusted func() bool
	inline  bool
}

func userID(id int64) string { return fmt.Sprint(id) }

func (q *botReq) t(ru, en string) string { return TL(q.lg, ru, en) }

func (q *botReq) btn(text, cmd, arg string) botButton {
	return botButton{Text: text, Data: botData(q.c.botKey(), cmd, arg)}
}

func botData(key, cmd, arg string) string {
	d := key + "|" + cmd
	if arg != "" {
		d += "|" + arg
	}
	return d
}

func (s *botSession) request(c *channel, trust int, m *botMessage, from int64) *botReq {
	q := &botReq{c: c, lg: parseLang(c.Lang)}
	s.mu.Lock()
	q.inline = s.inline
	s.mu.Unlock()
	q.name, _ = os.Hostname()
	for _, p := range c.Peers {
		if p.K == c.Self {
			q.name = p.N
		}
	}
	var known, ok bool
	q.trusted = func() bool {
		if !known {
			known, ok = true, trust == trustYes || (trust == trustAdmins && s.groupAdmin(c, fmt.Sprint(m.Chat.ID), from))
		}
		return ok
	}
	return q
}

func (s *botSession) handle(u botUpdate) {
	if cb := u.Callback; cb != nil && cb.Message != nil {
		s.handleButton(cb.ID, cb.From.ID, cb.Message, cb.Data)
		return
	} else if cb != nil && cb.InlineID != "" {
		s.handleInlineButton(cb.ID, cb.From.ID, cb.InlineID, cb.Data)
		return
	}
	if u.Inline != nil {
		s.handleInline(u.Inline)
		return
	}
	if u.Chosen != nil {
		s.handleChosen(u.Chosen)
		return
	}
	if u.Message != nil {
		s.handleText(u.Message)
	}
}

// splitCommand: "/status@ops_bot web 1" → "status", "web 1"; ok=false for anything
// that is not a command for this bot.
func (s *botSession) splitCommand(text string) (cmd, arg string, ok bool) {
	text = strings.TrimSpace(text)
	if !strings.HasPrefix(text, "/") {
		return "", "", false
	}
	cmd, arg, _ = strings.Cut(strings.ReplaceAll(text[1:], "\n", " "), " ")
	cmd, at, mentioned := strings.Cut(cmd, "@")
	s.mu.Lock()
	me := s.me
	s.mu.Unlock()
	if mentioned && !strings.EqualFold(at, me) {
		return "", "", false
	}
	return strings.ToLower(cmd), strings.TrimSpace(arg), cmd != ""
}

// takeServer finds a server's name at the start of the arguments.
func takeServer(peers []botPeer, arg string) (key, rest string) {
	best := ""
	low := strings.ToLower(arg)
	for _, p := range peers {
		n := strings.ToLower(p.N)
		if (low == n || strings.HasPrefix(low, n+" ")) && len(n) > len(best) {
			best, key = n, p.K
		}
	}
	if key == "" || len(best) > len(arg) {
		return "", arg
	}
	return key, strings.TrimSpace(arg[len(best):])
}

func (s *botSession) handleText(m *botMessage) {
	cmd, arg, ok := s.splitCommand(m.Text)
	if !ok && m.Chat.Type == "private" {
		cmd = keyCommand(m.Text)
		ok = cmd != ""
	}
	if !ok {
		return
	}
	var from int64
	if m.From != nil {
		from = m.From.ID
	}
	c, trust := s.channelFor(m, from)
	if c == nil {
		// A stranger learns nothing but the number the owner needs to let them in.
		b := s.bot()
		if (cmd == "start" || cmd == "id") && !s.knows(from) && s.answers(m, s.peers(), b.botKey(), time.Now()) {
			lg := parseLang(b.Lang)
			text := TL(lg, "Доступа пока нет. Его открывает владелец бота в приложении servermetric. Номер этого чата: ",
				"No access yet. The bot's owner gives it in the servermetric app. This chat's number: ") +
				"<code>" + fmt.Sprint(m.Chat.ID) + "</code>"
			_ = botSend(b, fmt.Sprint(m.Chat.ID), m.Thread, 0, botView{Text: text})
		}
		return
	}
	q := s.request(c, trust, m, from)
	if m.Chat.Type == "channel" && !q.trusted() {
		return
	}
	self := c.botKey()
	reply := func(v botView) { _ = botSend(*c, fmt.Sprint(m.Chat.ID), m.Thread, 0, v) }

	// Start in a private chat also brings up the keyboard.
	start := func(next botView) {
		v := q.help()
		if m.Chat.Type != "private" {
			v.Rows = next.Rows
			reply(v)
			return
		}
		v.Keys = q.keyboard()
		reply(v)
		reply(next)
	}
	if len(c.Peers) < 2 {
		if cmd == "start" {
			start(q.run("menu", ""))
			return
		}
		reply(q.run(cmd, arg))
		return
	}
	key, rest := takeServer(c.Peers, arg)
	switch {
	case key == self:
		reply(q.run(cmd, rest))
	case key != "":
		// Another server's.
	case cmd == "all":
		time.Sleep(q.stagger())
		reply(botView{Text: q.line()})
	case !s.answers(m, c.Peers, self, time.Now()):
	case cmd == "start":
		start(q.servers("st", ""))
	case cmd == "help":
		v := q.help()
		v.Rows = q.serverRows("st", "")
		reply(v)
	case cmd == "id":
		reply(q.run(cmd, arg))
	case cmd == "servers" || botCmds[cmd] == "":
		reply(q.servers("st", ""))
	case (cmd == "restart" || cmd == "logs") && arg != "" && len(arg) <= 48:
		// The name goes along: who has it is known only there.
		reply(q.servers(cmd[:1]+"n", arg))
	default:
		reply(q.servers(botCmds[cmd], arg))
	}
}

// stagger spreads the answers of many servers.
func (q *botReq) stagger() time.Duration {
	for i, p := range q.c.Peers {
		if p.K == q.c.Self {
			return time.Duration(i) * 400 * time.Millisecond
		}
	}
	return 0
}

func (s *botSession) handleButton(id string, from int64, m *botMessage, data string) {
	f := strings.SplitN(data, "|", 3)
	if len(f) < 2 {
		return
	}
	c, trust := s.channelFor(m, from)
	if c == nil || (f[0] != c.botKey() && f[0] != "*") {
		return
	}
	arg := ""
	if len(f) == 3 {
		arg = f[2]
	}
	q := s.request(c, trust, m, from)
	answer := func(text string) {
		p := map[string]any{"callback_query_id": id}
		if text != "" {
			p["text"] = text
		}
		_, _ = c.botCall("answerCallbackQuery", p)
	}
	if m.Chat.Type == "channel" && !q.trusted() {
		answer(q.t("Только для администраторов", "Admins only"))
		return
	}
	if f[0] == "*" && f[1] != "mu" {
		answer("")
		return // only muting goes to every server at once
	}
	if f[0] == "*" {
		// Every server does it and says so itself.
		answer("")
		time.Sleep(q.stagger())
		v := q.button(f[1], arg)
		_ = botSend(*c, fmt.Sprint(m.Chat.ID), m.Thread, 0, botView{Text: v.Text})
		return
	}
	if need := botNeeds[f[1]]; need != "" {
		if !q.trusted() {
			answer(q.t("Вам это не разрешено", "You aren't allowed to do this"))
			return
		}
		if need == "control" && c.Bot != "control" {
			answer(q.t("Управление выключено в настройках бота", "Control is off in the bot settings"))
			return
		}
	}
	answer("")
	// Alerts stay as they are: a button under one answers with a new message.
	edit := m.ID
	if strings.HasPrefix(arg, "!") {
		arg, edit = arg[1:], 0
	}
	if f[1] == "do" {
		_ = botSend(*c, fmt.Sprint(m.Chat.ID), m.Thread, edit, botView{Text: q.head("⏳") + q.t("Выполняю…", "Working…")})
	}
	_ = botSend(*c, fmt.Sprint(m.Chat.ID), m.Thread, edit, q.button(f[1], arg))
}

// botSend sends a view, or puts it in place of message `edit`.
func botSend(c channel, chat string, thread, edit int64, v botView) error {
	if v.Text == "" {
		return nil
	}
	p := map[string]any{"chat_id": chat, "text": v.Text, "parse_mode": "HTML", "disable_web_page_preview": true}
	if v.Keys != nil {
		p["reply_markup"] = v.Keys
	} else if len(v.Rows) > 0 {
		p["reply_markup"] = map[string]any{"inline_keyboard": v.Rows}
	}
	method := "sendMessage"
	if edit != 0 {
		method = "editMessageText"
		p["message_id"] = edit
	} else if thread != 0 {
		p["message_thread_id"] = thread
	}
	_, err := c.botCall(method, p)
	if err != nil && !strings.Contains(err.Error(), "not modified") {
		logf("бот %s: %v", c.Kind, err)
	}
	return err
}

// ---------- the worker ----------

func botChannels() map[string][]channel {
	out := map[string][]channel{}
	for _, c := range activeChannels() {
		if c.isBot() && c.Bot != "" {
			k := fmt.Sprint(c.tokenKey(), "/", c.Rev)
			out[k] = append(out[k], c)
		}
	}
	return out
}

// botWorker keeps one reader per bot while some channel has its commands on.
func botWorker() {
	announceBack()
	var mu sync.Mutex
	running := map[string]bool{}
	for {
		for key := range botChannels() {
			mu.Lock()
			busy := running[key]
			running[key] = true
			mu.Unlock()
			if busy {
				continue
			}
			go func(key string) {
				defer func() {
					mu.Lock()
					delete(running, key)
					mu.Unlock()
				}()
				defer guard("бот")
				runBot(key)
			}(key)
		}
		time.Sleep(5 * time.Second)
	}
}

func runBot(key string) {
	s := newBotSession()
	s.lastSeen = time.Now()
	fails := 0
	var noted time.Time
	notedErr := ""
	startedAt := time.Now().Unix()
	for {
		s.chans = botChannels()[key]
		if len(s.chans) == 0 {
			return
		}
		err := s.poll(time.Now())
		msg := ""
		if err != nil && !busyErr(err) {
			msg = cutRunes(err.Error(), 300)
		}
		if msg != notedErr || time.Since(noted) > time.Minute {
			noted, notedErr = time.Now(), msg
			noteBotRun(s.bot().tokenKey(), botRun{Started: startedAt, At: noted.Unix(), Error: msg})
		}
		wait := time.Duration(0)
		if s.shared(time.Now()) {
			wait = s.interval() + time.Duration(rand.Int63n(int64(time.Second)))
		}
		if err != nil {
			wait = botBackoff(err, fails, wait)
			if fails == 0 && wait >= 5*time.Second {
				logf("бот %s: %v", s.bot().Kind, err)
			}
			if wait >= 5*time.Second {
				fails++
			}
		} else {
			fails = 0
		}
		time.Sleep(wait)
	}
}

// busyErr: another program (or server) is asking for this bot's updates right now.
func busyErr(err error) bool {
	return strings.HasPrefix(err.Error(), "HTTP 409") && !strings.Contains(err.Error(), "webhook")
}

// botRun: how reading a bot's updates goes (unix seconds), for the app.
type botRun struct {
	Started int64  `json:"started"`
	At      int64  `json:"at"`
	Error   string `json:"error,omitempty"`
}

func botRunsPath() string { return filepath.Join(stateDir, "bot-runs.json") }

func loadBotRuns() map[string]botRun {
	m := map[string]botRun{}
	if b, err := os.ReadFile(botRunsPath()); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

func noteBotRun(key string, r botRun) {
	botChatsMu.Lock()
	defer botChatsMu.Unlock()
	m := loadBotRuns()
	m[key] = r
	if ensureStateDir() == nil {
		_ = writeJSONAtomic(botRunsPath(), m, 0o600)
	}
}

func botBackoff(err error, fails int, wait time.Duration) time.Duration {
	var perm permanentErr
	switch {
	case busyErr(err):
		// Two servers asked Telegram at the same moment: try again at a random time.
		return 300*time.Millisecond + time.Duration(rand.Int63n(int64(1500*time.Millisecond)))
	case errors.As(err, &perm):
		return 2 * time.Minute // a wrong token, a webhook: nothing to hurry for
	}
	if d := time.Duration(5<<min(fails, 4)) * time.Second; d > wait {
		return d
	}
	return wait
}

// ---------- chats the bot was seen in ----------

// The daemon takes the updates, so "find chat" in the app would see none: the chats
// are kept here.
func botChatsPath() string { return filepath.Join(stateDir, "bot-chats.json") }

var botChatsMu sync.Mutex

func loadSeenChats() map[string][]botChat {
	m := map[string][]botChat{}
	if b, err := os.ReadFile(botChatsPath()); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

func rememberChats(c channel, raw []byte) {
	chats, gone := parseBotChats(raw)
	if len(chats) == 0 && len(gone) == 0 {
		return
	}
	botChatsMu.Lock()
	defer botChatsMu.Unlock()
	m := loadSeenChats()
	k := c.tokenKey()
	old, _ := json.Marshal(m[k])
	m[k] = mergeChats(chats, m[k], gone)
	if now, _ := json.Marshal(m[k]); string(now) == string(old) {
		return
	}
	if ensureStateDir() == nil {
		_ = writeJSONAtomic(botChatsPath(), m, 0o600)
	}
}

// mergeChats: the new ones first, without repeats and those the bot has left.
func mergeChats(fresh, known []botChat, gone map[string]bool) []botChat {
	seen := map[string]bool{}
	out := []botChat{}
	for i, list := range [][]botChat{fresh, known} {
		for _, ch := range list {
			if seen[ch.ID] || (i == 1 && gone[ch.ID]) || len(out) >= 30 {
				continue
			}
			seen[ch.ID] = true
			out = append(out, ch)
		}
	}
	return out
}

// shortHash stands for a container's or service's name in a button (64 bytes at most).
func shortHash(s string) string {
	h := fnv.New64a()
	_, _ = h.Write([]byte(s))
	return fmt.Sprintf("%016x", h.Sum64())
}
