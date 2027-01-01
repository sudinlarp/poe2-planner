// Runs Lua 5.1 (liblua5.1.wasm from the MIT-licensed npm package wasmoon-lua5.1) without any other library.
const enc = new TextEncoder(), dec = new TextDecoder();

async function createLua(bytes, print) {
  let x, u8, dv;
  const mem = () => { if (!u8 || u8.buffer !== x.memory.buffer) { u8 = new Uint8Array(x.memory.buffer); dv = new DataView(x.memory.buffer); } return u8; };
  const table = () => x.__indirect_function_table;
  class LongJump extends Error {}
  const guard = (fn) => (i, ...a) => {
    const sp = x.emscripten_stack_get_current();
    try { return table().get(i)(...a); } catch (e) {
      x._emscripten_stack_restore(sp);
      if (!(e instanceof LongJump)) throw e;
      x.setThrew(1, 0);
    }
  };
  let line = '';
  const special = {
    exit: (c) => { throw new Error('exit ' + c); },
    _emscripten_throw_longjmp: () => { throw new LongJump(); },
    __assert_fail: () => { throw new Error('assert'); },
    clock_time_get: (id, prec, at) => { mem(); dv.setBigInt64(at, BigInt(Math.round(performance.now() * 1e6)), true); return 0; },
    emscripten_date_now: () => Date.now(),
    environ_sizes_get: (a, b) => { mem(); dv.setInt32(a, 0, true); dv.setInt32(b, 0, true); return 0; },
    environ_get: () => 0,
    fd_write: (fd, iov, n, out) => {
      mem(); let t = 0;
      for (let i = 0; i < n; i++) { const p = dv.getUint32(iov + i * 8, true), l = dv.getUint32(iov + i * 8 + 4, true); line += dec.decode(u8.slice(p, p + l)); t += l; }
      const s = line.split('\n'); line = s.pop(); if (print) s.forEach(print);
      dv.setUint32(out, t, true); return 0;
    },
    emscripten_resize_heap: (want) => {
      const now = x.memory.buffer.byteLength; want >>>= 0;
      try { x.memory.grow(Math.ceil((Math.max(want, Math.min(now * 1.25, now + 96 * 1048576)) - now) / 65536)); return 1; }
      catch { try { x.memory.grow(Math.ceil((want - now) / 65536)); return 1; } catch { return 0; } }
    }
  };
  const mod = await WebAssembly.compile(bytes), imports = {};
  for (const { module, name } of WebAssembly.Module.imports(mod))
    (imports[module] ??= {})[name] = special[name] || (name.startsWith('invoke_') ? guard() : name.startsWith('__syscall') ? () => -44 : () => 52);
  x = (await WebAssembly.instantiate(mod, imports)).exports;
  x.emscripten_stack_init?.();
  x.__wasm_call_ctors();

  // a JS function as a wasm (i32) -> i32 function
  const wrap = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127, 2, 7, 1, 1, 101, 1, 102, 0, 0, 7, 5, 1, 1, 102, 0, 0]));
  const cfunc = (f) => { const i = table().grow(1); table().set(i, new WebAssembly.Instance(wrap, { e: { f } }).exports.f); return i; };
  const L = x.luaL_newstate(), GLOBALS = -10002;
  x.luaL_openlibs(L);
  const alloc = (b) => { const p = x.malloc(b.length + 1); if (!p) throw new Error('out of memory'); mem().set(b, p); u8[p + b.length] = 0; return p; };
  const push = (L, s) => { const b = typeof s === 'string' ? enc.encode(s) : s, p = alloc(b); x.lua_pushlstring(L, p, b.length); x.free(p); };
  const str = (L, i) => {
    const n = x._emscripten_stack_alloc(8), p = x.lua_tolstring(L, i, n); mem();
    const r = p ? dec.decode(u8.slice(p, p + dv.getUint32(n, true))) : null;
    x._emscripten_stack_restore(n + 8 > 0 ? n + 16 & ~15 : n); return r;
  };
  const text = (L, i) => { const sp = x.emscripten_stack_get_current(), r = str(L, i); x._emscripten_stack_restore(sp); return r; };
  const names = {};
  const cstr = (s) => names[s] ??= alloc(enc.encode(s));
  const setGlobal = (name, f) => { x.lua_pushcclosure(L, cfunc(f), 0); x.lua_setfield(L, GLOBALS, cstr(name)); };
  const lib = (name, fns) => {
    x.lua_createtable(L, 0, 0);
    for (const k in fns) { x.lua_pushcclosure(L, cfunc(fns[k]), 0); x.lua_setfield(L, -2, cstr(k)); }
    x.lua_setfield(L, GLOBALS, cstr(name));
  };
  const num = (f) => (L) => { x.lua_pushnumber(L, f(x.lua_tonumber(L, 1), x.lua_tonumber(L, 2))); return 1; };
  const many = (f) => (L) => { let v = x.lua_tonumber(L, 1) | 0; for (let i = 2, n = x.lua_gettop(L); i <= n; i++) v = f(v, x.lua_tonumber(L, i) | 0); x.lua_pushnumber(L, v); return 1; };
  lib('bit', {
    band: many((a, b) => a & b), bor: many((a, b) => a | b), bxor: many((a, b) => a ^ b), tobit: many((a) => a),
    bnot: num((a) => ~a), lshift: num((a, n) => a << n), rshift: num((a, n) => a >>> n | 0), arshift: num((a, n) => a >> n),
    rol: num((a, n) => a << (n & 31) | (a >>> 0) >>> (32 - (n & 31)) % 32), ror: num((a, n) => a >>> (n & 31) | a << (32 - (n & 31)) % 32)
  });
  // runs a chunk of Lua and returns what it returns, as text
  const run = (code, name = '=run') => {
    const b = enc.encode(code), p = alloc(b), top = x.lua_gettop(L);
    try {
      let r = x.luaL_loadbuffer(L, p, b.length, cstr(name));
      if (!r) r = x.lua_pcall(L, 0, 1, 0);
      const t = text(L, -1);
      if (r) throw new Error(t || 'Lua error ' + r);
      return t;
    } finally { x.lua_settop(L, top); x.free(p); }
  };
  return { x, L, run, setGlobal, push, text, size: () => x.memory.buffer.byteLength };
}

// ---- one job: start Path of Building, test one build, report back
onmessage = async ({ data: { wasm, pob, boot, plan, iva, xml } }) => {
  try {
    const files = Object.assign({}, ...pob.map((b) => JSON.parse(dec.decode(b)))); pob.length = 0;
    const lua = await createLua(wasm), args = [xml, iva];
    lua.setGlobal('__file', (L) => { const s = files[lua.text(L, 1)]; if (s == null) return 0; lua.push(L, s); return 1; });
    lua.setGlobal('__arg', (L) => { lua.push(L, args[lua.x.lua_tonumber(L, 1) - 1]); return 1; });
    lua.setGlobal('__tell', (L) => { postMessage({ done: lua.x.lua_tonumber(L, 1), total: lua.x.lua_tonumber(L, 2) }); return 0; });
    lua.run(boot, '=boot');
    lua.run(files['HeadlessWrapper.lua'], '@HeadlessWrapper.lua');
    if (lua.run('return build and "ok" or tostring(__mainObject__.promptMsg)') !== 'ok') throw new Error('Path of Building did not start');
    lua.run(plan, '=plan');
    postMessage({ result: JSON.parse(lua.run('return plan()')), mb: Math.round(lua.size() / 1048576) });
  } catch (e) { postMessage({ error: String(e?.message || e).slice(0, 300) }); }
};
