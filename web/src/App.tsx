import { useEffect, useRef, useState } from 'react';
import { apiFetch, type CartState, type UserProfile } from './api';
import { SafeMarkdown } from './markdown';

const CITIES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 }
};

const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];

interface ToolTrace {
  toolCallId: string;
  toolName: string;
  input: unknown;
  output?: unknown;
  isError?: boolean;
}

interface ChatMessage {
  role: 'user' | 'assistant' | 'status';
  content: string;
  traces?: ToolTrace[];
}

interface ActiveOrder {
  order_id: string;
  restaurant_name: string;
  status: string;
  eta_minutes: number;
}

interface GroupState {
  token: string;
  owner_name: string;
  city: string;
  budget: number | null;
  restaurant_id: string | null;
  restaurant_name: string | null;
  items: Array<{ dish_id: string; name: string; unit_price: number; quantity: number; line_total: number }>;
  total: number;
  contributions: Array<{ friend_name: string; dish_id: string; dish_name: string; quantity: number }>;
}

export function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('tg_token'));
  const [user, setUser] = useState<UserProfile | null>(null);
  const [view, setView] = useState<'chat' | 'profile'>('chat');
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authError, setAuthError] = useState<string | null>(null);

  // Auth form
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('Guest');
  const [diet, setDiet] = useState<UserProfile['diet']>('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [city, setCity] = useState('Bengaluru');
  const [addressLabel, setAddressLabel] = useState('City Center');
  const [defaultBudget, setDefaultBudget] = useState<string>('500');

  // Chat & cart
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [cart, setCart] = useState<CartState | null>(null);
  const [activeOrder, setActiveOrder] = useState<ActiveOrder | null>(null);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [chatBudget, setChatBudget] = useState<number | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const [groupShareUrl, setGroupShareUrl] = useState<string | null>(null);

  // Friend group-order mode via ?group=<token>
  const [groupToken] = useState<string | null>(() => new URLSearchParams(window.location.search).get('group'));
  const [groupState, setGroupState] = useState<GroupState | null>(null);
  const [friendName, setFriendName] = useState('');
  const [friendDiet, setFriendDiet] = useState<UserProfile['diet']>('veg');
  const [friendAllergens, setFriendAllergens] = useState<string[]>([]);
  const [groupRestaurants, setGroupRestaurants] = useState<Array<{ id: string; name: string; cuisine: string }>>([]);
  const [groupMenu, setGroupMenu] = useState<Array<{ id: string; name: string; price: number; spice_level: number }>>([]);
  const [groupMsg, setGroupMsg] = useState<string | null>(null);

  const subscribeOrderSse = (tok: string, orderId: string, restaurantName: string, etaMinutes: number) => {
    const controller = new AbortController();
    let lastStatus = '';
    setActiveOrder({ order_id: orderId, restaurant_name: restaurantName, status: 'PLACED', eta_minutes: etaMinutes });

    void (async () => {
      try {
        const res = await fetch(`/api/orders/${orderId}/events`, {
          headers: { Authorization: `Bearer ${tok}` },
          signal: controller.signal
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop() ?? '';
          for (const part of parts) {
            if (!part.startsWith('data: ')) continue;
            const ev = JSON.parse(part.slice(6)) as { order_id: string; status: string };
            setActiveOrder((prev) =>
              prev && prev.order_id === ev.order_id ? { ...prev, status: ev.status } : prev
            );
            if (ev.status !== lastStatus) {
              lastStatus = ev.status;
              setMessages((prev) => [
                ...prev,
                {
                  role: 'status',
                  content: `Live order update (${restaurantName}): ${ev.status.replace(/_/g, ' ')}`
                }
              ]);
            }
          }
        }
      } catch {
        // aborted or closed
      }
    })();

    return () => controller.abort();
  };

  const loadProfileAndCart = async (tok: string) => {
    try {
      const [p, c, ordersResp] = await Promise.all([
        apiFetch<UserProfile>('/api/profile', tok),
        apiFetch<CartState>('/api/cart', tok),
        apiFetch<{ orders: ActiveOrder[] }>('/api/orders', tok)
      ]);
      setUser(p);
      setName(p.name);
      setDiet(p.diet);
      setAllergens(p.allergens);
      setCity(p.city);
      setAddressLabel(p.address_label);
      setDefaultBudget(p.default_budget ? String(p.default_budget) : '');
      setCart(c);
      const live = ordersResp.orders.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
      if (live) {
        subscribeOrderSse(tok, live.order_id, live.restaurant_name, live.eta_minutes);
      }
    } catch {
      localStorage.removeItem('tg_token');
      setToken(null);
      setUser(null);
    }
  };

  useEffect(() => {
    if (groupToken) {
      void (async () => {
        try {
          const st = await apiFetch<GroupState>(`/api/group/${groupToken}`, null);
          setGroupState(st);
        } catch (err) {
          setGroupMsg(err instanceof Error ? err.message : 'Invalid group link');
        }
      })();
    } else if (token) {
      void loadProfileAndCart(token);
    }
  }, [token, groupToken]);

  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const handleCreateGroupLink = async () => {
    if (!token) return;
    const res = await apiFetch<{ share_path: string }>('/api/group', token, { method: 'POST' });
    setGroupShareUrl(`${window.location.origin}${res.share_path}`);
  };

  const loadGroupRestaurants = async () => {
    if (!groupToken) return;
    setGroupMsg(null);
    const params = new URLSearchParams({
      diet: friendDiet,
      allergens: friendAllergens.join(',')
    });
    const res = await apiFetch<{ restaurants: Array<{ id: string; name: string; cuisine: string }> }>(
      `/api/group/${groupToken}/restaurants?${params.toString()}`,
      null
    );
    setGroupRestaurants(res.restaurants);
    setGroupMenu([]);
  };

  const loadGroupMenu = async (restId: string) => {
    if (!groupToken) return;
    setGroupMsg(null);
    const params = new URLSearchParams({
      diet: friendDiet,
      allergens: friendAllergens.join(',')
    });
    const res = await apiFetch<{ dishes: Array<{ id: string; name: string; price: number; spice_level: number }> }>(
      `/api/group/${groupToken}/restaurants/${restId}/menu?${params.toString()}`,
      null
    );
    setGroupMenu(res.dishes);
  };

  const addFriendItem = async (dishId: string) => {
    if (!groupToken || !friendName.trim()) {
      setGroupMsg('Please enter your name first.');
      return;
    }
    setGroupMsg(null);
    try {
      const updated = await apiFetch<GroupState>(`/api/group/${groupToken}/items`, null, {
        method: 'POST',
        body: JSON.stringify({
          friend_name: friendName.trim(),
          friend_diet: friendDiet,
          friend_allergens: friendAllergens,
          dish_id: dishId,
          quantity: 1
        })
      });
      setGroupState(updated);
      setGroupMsg('Added to host cart!');
    } catch (err) {
      setGroupMsg(err instanceof Error ? err.message : 'Failed to add item');
    }
  };

  const refreshCart = async () => {
    if (!token) return;
    const c = await apiFetch<CartState>('/api/cart', token);
    setCart(c);
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      if (authMode === 'login') {
        const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/login', null, {
          method: 'POST',
          body: JSON.stringify({ email, password })
        });
        localStorage.setItem('tg_token', res.token);
        setToken(res.token);
        setUser(res.user);
      } else {
        const coords = CITIES[city] ?? CITIES.Bengaluru!;
        const res = await apiFetch<{ token: string; user: UserProfile }>('/api/auth/signup', null, {
          method: 'POST',
          body: JSON.stringify({
            email,
            password,
            name,
            diet,
            allergens,
            city,
            address_label: addressLabel,
            lat: coords.lat,
            lng: coords.lng,
            default_budget: defaultBudget ? Number(defaultBudget) : null
          })
        });
        localStorage.setItem('tg_token', res.token);
        setToken(res.token);
        setUser(res.user);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed');
    }
  };

  const handleLogout = async () => {
    if (token) {
      try {
        await apiFetch('/api/auth/logout', token, { method: 'POST' });
      } catch {
        // ignore
      }
    }
    localStorage.removeItem('tg_token');
    setToken(null);
    setUser(null);
    setCart(null);
    setMessages([]);
    setSessionId(undefined);
    setChatBudget(null);
    setActiveOrder(null);
    setGroupShareUrl(null);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    const coords = CITIES[city] ?? CITIES.Bengaluru!;
    const updated = await apiFetch<UserProfile>('/api/profile', token, {
      method: 'PATCH',
      body: JSON.stringify({
        name,
        diet,
        allergens,
        city,
        address_label: addressLabel,
        lat: coords.lat,
        lng: coords.lng,
        default_budget: defaultBudget ? Number(defaultBudget) : null
      })
    });
    setUser(updated);
    setView('chat');
  };

  const toggleAllergen = (a: string) => {
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]));
  };

  const sendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !input.trim() || streaming) return;

    const userMsg: ChatMessage = { role: 'user', content: input.trim() };
    const history = [...messages, userMsg];
    setMessages([...history, { role: 'assistant', content: '', traces: [] }]);
    setInput('');
    setStreaming(true);

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          sessionId,
          messages: history
            .filter((m): m is ChatMessage & { role: 'user' | 'assistant' } => m.role !== 'status')
            .map((m) => ({ role: m.role, content: m.content }))
        })
      });

      if (!res.ok || !res.body) {
        throw new Error(`Chat request failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';

        for (const chunk of chunks) {
          if (!chunk.startsWith('data: ')) continue;
          const ev = JSON.parse(chunk.slice(6)) as {
            type: string;
            sessionId?: string;
            text?: string;
            toolCallId?: string;
            toolName?: string;
            input?: unknown;
            output?: unknown;
            isError?: boolean;
            orderId?: string;
            restaurantName?: string;
            etaMinutes?: number;
            message?: string;
            budget?: number | null;
          };

          if (ev.type === 'session' && ev.sessionId) {
            setSessionId(ev.sessionId);
            setChatBudget(ev.budget ?? null);
          } else if (ev.type === 'text-delta' && ev.text) {
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === 'assistant') {
                copy[copy.length - 1] = { ...last, content: last.content + ev.text };
              }
              return copy;
            });
          } else if (ev.type === 'tool-call' && ev.toolCallId && ev.toolName) {
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === 'assistant') {
                const traces = [...(last.traces ?? []), { toolCallId: ev.toolCallId!, toolName: ev.toolName!, input: ev.input }];
                copy[copy.length - 1] = { ...last, traces };
              }
              return copy;
            });
          } else if (ev.type === 'tool-result' && ev.toolCallId) {
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === 'assistant') {
                const traces = (last.traces ?? []).map((t) =>
                  t.toolCallId === ev.toolCallId ? { ...t, output: ev.output, isError: ev.isError } : t
                );
                copy[copy.length - 1] = { ...last, traces };
              }
              return copy;
            });
          } else if (ev.type === 'cart-updated') {
            void refreshCart();
          } else if (ev.type === 'order-placed' && ev.orderId && ev.restaurantName) {
            subscribeOrderSse(token, ev.orderId, ev.restaurantName, ev.etaMinutes ?? 30);
          } else if (ev.type === 'error') {
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last?.role === 'assistant') {
                copy[copy.length - 1] = { ...last, content: last.content || (ev.message ?? 'Error occurred.') };
              }
              return copy;
            });
          }
        }
      }
    } catch (err) {
      setMessages((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last?.role === 'assistant') {
          copy[copy.length - 1] = {
            ...last,
            content: err instanceof Error ? err.message : 'Failed to reach Genie.'
          };
        }
        return copy;
      });
    } finally {
      setStreaming(false);
      void refreshCart();
    }
  };

  if (groupToken) {
    return (
      <div>
        <div className="topbar">
          <div className="brand">
            <span className="brand-dot" />
            Twiggy Genie · Group Order
          </div>
        </div>
        <div className="profile-wrap" style={{ maxWidth: 680 }}>
          {!groupState ? (
            <div className="error-text">{groupMsg ?? 'Loading group order...'}</div>
          ) : (
            <>
              <h2 style={{ marginTop: 0 }}>
                {groupState.owner_name}'s Group Order ({groupState.city})
              </h2>
              <div className="muted" style={{ marginBottom: 12 }}>
                Host budget: {groupState.budget ? `₹${groupState.budget}` : 'No limit'} · Current total: ₹{groupState.total}
                {groupState.restaurant_name ? ` · Locked to ${groupState.restaurant_name}` : ''}
              </div>
              <div className="field">
                <label>Your Name</label>
                <input value={friendName} onChange={(e) => setFriendName(e.target.value)} placeholder="e.g. Priya" />
              </div>
              <div className="field">
                <label>Your Diet</label>
                <select value={friendDiet} onChange={(e) => setFriendDiet(e.target.value as UserProfile['diet'])}>
                  <option value="veg">Veg</option>
                  <option value="jain">Jain</option>
                  <option value="eggetarian">Eggetarian</option>
                  <option value="nonveg">Non-Veg</option>
                </select>
              </div>
              <div className="field">
                <label>Your Allergens</label>
                <div className="pill-row">
                  {ALLERGENS.map((a) => (
                    <span
                      key={a}
                      className={`pill ${friendAllergens.includes(a) ? 'active' : ''}`}
                      onClick={() =>
                        setFriendAllergens((p) => (p.includes(a) ? p.filter((x) => x !== a) : [...p, a]))
                      }
                    >
                      {a}
                    </span>
                  ))}
                </div>
              </div>
              <button type="button" className="primary" onClick={loadGroupRestaurants}>
                Browse Safe Restaurants
              </button>
              {groupMsg && <div className="warn" style={{ marginTop: 8 }}>{groupMsg}</div>}

              {groupRestaurants.length > 0 && (
                <div style={{ marginTop: 14 }}>
                  <div className="muted">Restaurants:</div>
                  <div className="pill-row" style={{ marginTop: 6 }}>
                    {groupRestaurants.map((r) => (
                      <button key={r.id} type="button" onClick={() => loadGroupMenu(r.id)}>
                        {r.name} ({r.cuisine})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {groupMenu.length > 0 && (
                <div style={{ marginTop: 14 }}>
                  <div className="muted">Safe Dishes:</div>
                  {groupMenu.map((d) => (
                    <div key={d.id} className="cart-row">
                      <span>{d.name} (₹{d.price})</span>
                      <button type="button" onClick={() => addFriendItem(d.id)}>Add</button>
                    </div>
                  ))}
                </div>
              )}

              <div className="card" style={{ marginTop: 16 }}>
                <h3>Group Cart Items (Only {groupState.owner_name} can preview & place)</h3>
                {groupState.contributions.length === 0 ? (
                  <div className="muted">No items added yet.</div>
                ) : (
                  groupState.contributions.map((c, i) => (
                    <div key={i} className="cart-row">
                      <span>{c.friend_name}: {c.dish_name} × {c.quantity}</span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  if (!token || !user) {
    return (
      <div>
        <div className="topbar">
          <div className="brand">
            <span className="brand-dot" />
            Twiggy Genie
          </div>
        </div>
        <form className="auth-wrap" onSubmit={handleAuthSubmit}>
          <h2 style={{ marginTop: 0 }}>{authMode === 'login' ? 'Log in to Twiggy Genie' : 'Create your Twiggy account'}</h2>
          <div className="field">
            <label>Email</label>
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="field">
            <label>Password</label>
            <input type="password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {authMode === 'signup' && (
            <>
              <div className="field">
                <label>Name</label>
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="field">
                <label>City</label>
                <select value={city} onChange={(e) => setCity(e.target.value)}>
                  {Object.keys(CITIES).map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Address</label>
                <input value={addressLabel} onChange={(e) => setAddressLabel(e.target.value)} />
              </div>
              <div className="field">
                <label>Diet</label>
                <select value={diet} onChange={(e) => setDiet(e.target.value as UserProfile['diet'])}>
                  <option value="veg">Veg</option>
                  <option value="jain">Jain</option>
                  <option value="eggetarian">Eggetarian</option>
                  <option value="nonveg">Non-Veg</option>
                </select>
              </div>
              <div className="field">
                <label>Allergens</label>
                <div className="pill-row">
                  {ALLERGENS.map((a) => (
                    <span
                      key={a}
                      className={`pill ${allergens.includes(a) ? 'active' : ''}`}
                      onClick={() => toggleAllergen(a)}
                    >
                      {a}
                    </span>
                  ))}
                </div>
              </div>
              <div className="field">
                <label>Default Budget (₹)</label>
                <input type="number" min={1} value={defaultBudget} onChange={(e) => setDefaultBudget(e.target.value)} />
              </div>
            </>
          )}
          {authError && <div className="error-text">{authError}</div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button type="submit" className="primary" style={{ flex: 1 }}>
              {authMode === 'login' ? 'Log in' : 'Sign up'}
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthError(null);
                setAuthMode(authMode === 'login' ? 'signup' : 'login');
              }}
            >
              {authMode === 'login' ? 'Need an account?' : 'Have an account?'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div>
      <div className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          Twiggy Genie
          <span className="muted">({user.city} · {user.diet})</span>
        </div>
        <div className="nav-actions">
          <button onClick={() => setView(view === 'chat' ? 'profile' : 'chat')}>
            {view === 'chat' ? 'Profile' : 'Back to Chat'}
          </button>
          <button onClick={handleLogout}>Log out</button>
        </div>
      </div>

      {view === 'profile' ? (
        <form className="profile-wrap" onSubmit={handleSaveProfile}>
          <h2 style={{ marginTop: 0 }}>Your Profile</h2>
          <div className="field">
            <label>Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label>City</label>
            <select value={city} onChange={(e) => setCity(e.target.value)}>
              {Object.keys(CITIES).map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Address</label>
            <input value={addressLabel} onChange={(e) => setAddressLabel(e.target.value)} />
          </div>
          <div className="field">
            <label>Diet</label>
            <select value={diet} onChange={(e) => setDiet(e.target.value as UserProfile['diet'])}>
              <option value="veg">Veg</option>
              <option value="jain">Jain</option>
              <option value="eggetarian">Eggetarian</option>
              <option value="nonveg">Non-Veg</option>
            </select>
          </div>
          <div className="field">
            <label>Allergens</label>
            <div className="pill-row">
              {ALLERGENS.map((a) => (
                <span
                  key={a}
                  className={`pill ${allergens.includes(a) ? 'active' : ''}`}
                  onClick={() => toggleAllergen(a)}
                >
                  {a}
                </span>
              ))}
            </div>
          </div>
          <div className="field">
            <label>Default Budget (₹)</label>
            <input type="number" min={1} value={defaultBudget} onChange={(e) => setDefaultBudget(e.target.value)} />
          </div>
          <button type="submit" className="primary">Save Profile</button>
        </form>
      ) : (
        <div className="layout">
          <div className="chat-pane">
            <div className="messages" ref={messagesRef}>
              {messages.length === 0 && (
                <div className="muted">
                  Ask Genie to find dishes or place an order. Try: "order something spicy under 300 that arrives in 30 minutes".
                </div>
              )}
              {messages.map((m, idx) => (
                <div key={idx} className={`msg ${m.role}`}>
                  {m.traces && m.traces.length > 0 && (
                    <div className="trace-list">
                      {m.traces.map((t) => {
                        const open = Boolean(expandedTraces[t.toolCallId]);
                        return (
                          <div key={t.toolCallId} className={`trace-item ${t.isError ? 'err' : ''}`}>
                            <div
                              className="trace-header"
                              style={{ cursor: 'pointer' }}
                              onClick={() =>
                                setExpandedTraces((p) => ({ ...p, [t.toolCallId]: !p[t.toolCallId] }))
                              }
                            >
                              <span>⚡ {t.toolName}</span>
                              <span>{t.output === undefined ? 'running...' : t.isError ? 'error' : open ? 'hide' : 'view'}</span>
                            </div>
                            {open && (
                              <pre className="trace-body">
                                {JSON.stringify({ input: t.input, output: t.output }, null, 2)}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div>
                    {m.role === 'assistant' ? (
                      <SafeMarkdown content={m.content || (streaming && idx === messages.length - 1 ? '...' : '')} />
                    ) : (
                      m.content || (streaming && idx === messages.length - 1 ? '...' : '')
                    )}
                  </div>
                </div>
              ))}
            </div>

            <form className="composer" onSubmit={sendMessage}>
              <input
                placeholder="Ask Genie what you'd like to eat..."
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={streaming}
              />
              <button type="submit" className="primary" disabled={streaming || !input.trim()}>
                {streaming ? 'Thinking...' : 'Send'}
              </button>
            </form>
          </div>

          <div className="side-pane">
            <div className="card">
              <h3>Live Cart</h3>
              {!cart || cart.items.length === 0 ? (
                <div className="muted">Your cart is empty.</div>
              ) : (
                <>
                  <div className="muted" style={{ marginBottom: 8 }}>{cart.restaurant_name}</div>
                  {cart.items.map((it) => (
                    <div key={it.dish_id} className="cart-row">
                      <span>{it.name} × {it.quantity}</span>
                      <span>₹{it.line_total}</span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10, fontWeight: 600 }}>
                    <span>Total</span>
                    <span>₹{cart.total}</span>
                  </div>
                  {cart.estimated_eta_minutes !== null && (
                    <div className="muted" style={{ marginTop: 4 }}>ETA ~{cart.estimated_eta_minutes} min</div>
                  )}
                  {cart.budget_warning && <div className="warn">{cart.budget_warning}</div>}
                </>
              )}
              <div style={{ marginTop: 10 }}>
                <button type="button" onClick={handleCreateGroupLink} style={{ width: '100%' }}>
                  Share Group Order Link
                </button>
                {groupShareUrl && (
                  <div className="muted" style={{ marginTop: 6, wordBreak: 'break-all' }}>
                    {groupShareUrl}
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <h3>Active Constraints</h3>
              <div className="muted">Diet: {user.diet}</div>
              <div className="muted">Allergens: {user.allergens.length ? user.allergens.join(', ') : 'none'}</div>
              <div className="muted">Default budget: {user.default_budget ? `₹${user.default_budget}` : 'none'}</div>
              {chatBudget && <div className="muted">This chat's budget: ₹{chatBudget}</div>}
            </div>

            {activeOrder && (
              <div className="card">
                <h3>Live Order</h3>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{activeOrder.restaurant_name}</div>
                <div style={{ color: 'var(--ok)', fontWeight: 600, marginTop: 4 }}>
                  {activeOrder.status.replace(/_/g, ' ')}
                </div>
                <div className="muted" style={{ marginTop: 4 }}>ETA ~{activeOrder.eta_minutes} min</div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
