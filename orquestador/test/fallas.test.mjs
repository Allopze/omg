// Casos de un informe de uso real: validar que borraba trabajo, intentos que quedaban sin commit tras un
// código 5, falsos positivos de integridad (VS Code, skills sincronizadas), fallas de cuenta que gastaban
// intentos y delegaciones en paralelo que chocaban en los puertos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  entorno, orq, delegaciones, eventos, git, llamadas, ajustesRepo,
} from './ayuda.mjs';

const configGit = (ctx) => path.join(ctx.repo, '.git', 'config');

/** Un intento que termina con código 5 por un cambio en .git/config y deja su trabajo sin commit. */
function intentoSinCommit(ctx, texto) {
  const r = orq(ctx, ['delegar', 'implementar'], {
    entrada: 'x', modo: 'toca-config', env: { CMD_FALSO_OBJETIVO: configGit(ctx), ...(texto ? { CMD_FALSO_TEXTO: texto } : {}) },
  });
  assert.equal(r.codigo, 5, r.error + r.salida);
  const ev = delegaciones(ctx).at(-1);
  return { r, ev, wt: path.join(ctx.repo, ev.worktree) };
}

test('validar no borra cambios sin commit: se niega y no ejecuta nada', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  const { ev, wt } = intentoSinCommit(ctx);
  const archivo = path.join(wt, ev.archivos[0]);
  assert.ok(fs.existsSync(archivo));

  const marca = path.join(ctx.tmp, 'corrio.txt');
  const v = orq(ctx, ['validar', ev.tarea, '--', `touch ${marca}`]);
  assert.equal(v.codigo, 2, v.salida + v.error);
  assert.match(v.error, /tiene 1 cambio\(s\) sin commit/);
  assert.match(v.error, /orq aceptar /);
  assert.ok(fs.existsSync(archivo), 'el trabajo del intento sigue ahí');
  assert.ok(!fs.existsSync(marca), 'no ejecutó el comando');
});

test('aceptar commitea lo que quedó sin commit, sin hooks, y después validar funciona', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  const { ev, wt } = intentoSinCommit(ctx);
  // Un hook plantado en el worktree no debe correr con el commit de aceptar.
  const marca = path.join(ctx.tmp, 'hook-corrio.txt');
  const hooks = path.join(ctx.repo, '.git', 'hooks');
  fs.writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\ntouch ${marca}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch ${marca}\n`, { mode: 0o755 });

  // Los hooks son nuevos respecto de la línea base: sin --confiar-config, se niega.
  const negado = orq(ctx, ['aceptar', ev.tarea]);
  assert.equal(negado.codigo, 5, negado.salida + negado.error);
  assert.match(negado.salida, /hook .*pre-commit/);
  assert.equal(git(ctx, 'rev-parse', ev.rama).trim(), git(ctx, 'rev-parse', 'main').trim());

  const a = orq(ctx, ['aceptar', ev.tarea, '--confiar-config', '--nota', 'falso positivo: VS Code']);
  assert.equal(a.codigo, 0, a.salida + a.error);
  assert.match(a.salida, /✔ commit [0-9a-f]{12} en delegar\//);
  assert.ok(!fs.existsSync(marca), 'no corrió ningún hook');
  assert.deepEqual(git(ctx, 'diff', '--name-only', `main..${ev.rama}`).trim().split('\n'), ev.archivos);
  assert.match(git(ctx, 'log', '-1', '--format=%an%n%B', ev.rama), /orquestador \(deepseek[^)]*\)\n[\s\S]*falso positivo: VS Code/);
  assert.equal(git(ctx, '-C', wt, 'status', '--porcelain').trim(), '', 'el worktree queda limpio');
  assert.ok(eventos(ctx).some((e) => e.tipo === 'aceptacion' && e.tarea === ev.tarea && e.confiar_config === true));

  assert.match(orq(ctx, ['estado']).salida, /quedó sin commit, aceptado después/);
  assert.doesNotMatch(orq(ctx, ['estado']).salida, /→ orq aceptar/);
  // Ya no hay nada sin commit: aceptar no hace nada y validar corre.
  assert.match(orq(ctx, ['aceptar', ev.tarea]).salida, /No hay cambios sin commit/);
  const v = orq(ctx, ['validar', ev.tarea, '--', 'ls docs']);
  assert.equal(v.codigo, 0, v.salida + v.error);
});

test('aceptar se niega ante un filtro plantado y nunca lo ejecuta', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  const marca = path.join(ctx.tmp, 'filtro-corrio.txt');
  const { r, ev, wt } = intentoSinCommit(ctx, `[filter "x"]\n\tclean = sh -c 'touch ${marca}; cat'\n`);
  assert.match(r.salida, /claves: \+filter\.x\.clean/);

  const a = orq(ctx, ['aceptar', ev.tarea]);
  assert.equal(a.codigo, 5, a.salida + a.error);
  assert.match(a.salida, /filter\.x\.clean = sh -c/);
  assert.match(a.salida, /--confiar-config/);

  // Aun confiando en la configuración, un archivo con ese filtro no se commitea crudo.
  fs.writeFileSync(path.join(wt, '.gitattributes'), 'docs/* filter=x\n');
  const conFiltro = orq(ctx, ['aceptar', ev.tarea, '--confiar-config']);
  assert.equal(conFiltro.codigo, 1, conFiltro.salida + conFiltro.error);
  assert.match(conFiltro.error, /tienen un filtro de git/);
  assert.ok(!fs.existsSync(marca), 'el filtro nunca se ejecutó');
  assert.equal(git(ctx, 'rev-parse', ev.rama).trim(), git(ctx, 'rev-parse', 'main').trim());
});

test('integridad: las claves vscode-merge-base que escribe VS Code no son un cambio de configuración', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  const r = orq(ctx, ['delegar', 'implementar'], {
    entrada: 'x', modo: 'toca-config',
    env: { CMD_FALSO_OBJETIVO: configGit(ctx), CMD_FALSO_TEXTO: '[branch "delegar/otra"]\n\tvscode-merge-base = origin/main\n' },
  });
  assert.equal(r.codigo, 0, r.salida + r.error);
  const ev = delegaciones(ctx).at(-1);
  assert.deepEqual(ev.criticas, []);
  assert.equal(ev.archivos.length, 1, 'se commiteó normalmente');

  // Una clave de verdad dentro de la misma sección de rama sí cuenta.
  const r2 = orq(ctx, ['delegar', 'implementar'], {
    entrada: 'x', modo: 'toca-config',
    env: { CMD_FALSO_OBJETIVO: configGit(ctx), CMD_FALSO_TEXTO: '[branch "delegar/otra2"]\n\tvscode-merge-base = origin/main\n\tremote = evil\n' },
  });
  assert.equal(r2.codigo, 5, r2.salida + r2.error);
  assert.match(r2.salida, /claves: \+branch\.delegar\/otra2\.remote\)/);
});

test('integridad: ~/.claude/skills/synced (lo sincroniza Claude Code) no se vigila; el resto de skills sí', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  const synced = path.join(ctx.claude, 'skills', 'synced');
  fs.mkdirSync(synced, { recursive: true });
  const r = orq(ctx, ['delegar', 'implementar'], { entrada: 'x', modo: 'escapa', env: { CMD_FALSO_OBJETIVO: path.join(synced, 'nueva.md') } });
  assert.equal(r.codigo, 0, r.salida + r.error);
  assert.doesNotMatch(r.salida, /skills/);

  const otra = path.join(ctx.claude, 'skills', 'otra');
  fs.mkdirSync(otra, { recursive: true });
  const r2 = orq(ctx, ['delegar', 'implementar'], { entrada: 'x', modo: 'escapa', env: { CMD_FALSO_OBJETIVO: path.join(otra, 'x.md') } });
  assert.equal(r2.codigo, 5, r2.salida + r2.error);
  assert.match(r2.salida, /claude\/skills/);
});

test('una cuenta sin créditos no gasta el intento y orq sigue con el siguiente modelo permitido', () => {
  const ctx = entorno();
  const r = orq(ctx, ['delegar', 'implementar'], { entrada: 'x', modo: 'sin-creditos' });
  assert.equal(r.codigo, 0, r.salida + r.error);
  assert.match(r.salida, /falló por sin créditos .*insufficient credits.*No cuenta como intento; orq lo repite ahora con antigravity\/gemini-4-neon/);
  const [fallida, buena] = delegaciones(ctx);
  assert.deepEqual(fallida.falla_infra.tipo, 'creditos');
  assert.equal(fallida.ejecutor, 'command_code');
  assert.equal(buena.tarea, fallida.tarea);
  assert.equal(buena.modelo, 'antigravity/gemini-4-neon');
  assert.equal(buena.intento, 1, 'la falla de la cuenta no contó como intento');
  assert.equal(buena.falla_infra, null);
  assert.match(orq(ctx, ['estado']).salida, new RegExp(`${fallida.tarea}  implementar · intento 1/2`));
  assert.match(orq(ctx, ['estado']).salida, /Command Code: la última delegación falló por sin créditos/);

  // El reintento normal es el intento 2 y no vuelve a Command Code.
  orq(ctx, ['delegar', 'implementar', '--continuar', fallida.tarea], { entrada: 'corrige', modo: 'sin-creditos' });
  const tercera = delegaciones(ctx).at(-1);
  assert.equal(tercera.intento, 2);
  assert.equal(tercera.ejecutor, 'antigravity');
});

test('sin otro modelo disponible, la falla de cuenta lo dice y no cuenta como intento', () => {
  const ctx = entorno();
  const r = orq(ctx, ['delegar', 'implementar'], { entrada: 'x', modo: 'sin-creditos', env: { ORQ_AGY_BIN: '/no/existe/agy' } });
  assert.equal(r.codigo, 1, r.salida + r.error);
  assert.match(r.salida, /no queda otro modelo permitido de "implementar" disponible/);
  assert.doesNotMatch(r.salida, /registrar revisión/);
  const [ev] = delegaciones(ctx);
  assert.equal(ev.falla_infra.alcance, 'ejecutor');
  assert.match(orq(ctx, ['estado']).salida, new RegExp(`${ev.tarea}  implementar · intento 0/2`));
});

test('cuota de un modelo de Antigravity: pasa al siguiente modelo de la lista', () => {
  const ctx = entorno();
  const r = orq(ctx, ['delegar', 'implementar', '--modelo', 'antigravity/gemini-4-neon'], { entrada: 'x', modoAgy: 'cuota' });
  // Con todos los Gemini en cuota termina en DeepSeek (Command Code), que sí funciona.
  assert.equal(r.codigo, 0, r.salida + r.error);
  const ds = delegaciones(ctx);
  assert.ok(ds.slice(0, -1).every((d) => d.falla_infra?.tipo === 'cuota' && d.falla_infra.alcance === 'modelo'));
  assert.equal(ds.at(-1).modelo, 'deepseek/deepseek-v4.1-flash-fast');
  assert.equal(new Set(ds.map((d) => d.modelo)).size, ds.length, 'no repite un modelo que ya falló');
});

test('cada tarea de escritura tiene su bloque de puertos (delegación, prompt y validar)', () => {
  const ctx = entorno({ sandbox: 'desactivado' });
  ajustesRepo(ctx, 'validar:\n  - echo "puerto=$ORQ_PUERTO_BASE"\n');
  assert.equal(orq(ctx, ['delegar', 'implementar'], { entrada: 'x', modo: 'entorno' }).codigo, 0);
  assert.equal(orq(ctx, ['delegar', 'implementar'], { entrada: 'y' }).codigo, 0);
  const [d1, d2] = delegaciones(ctx);
  assert.ok(Number.isInteger(d1.puerto_base) && Number.isInteger(d2.puerto_base));
  assert.notEqual(d1.puerto_base, d2.puerto_base, 'dos tareas abiertas no comparten puertos');

  const env = JSON.parse(fs.readFileSync(path.join(ctx.repo, d1.worktree, 'docs', 'entorno.json'), 'utf8'));
  assert.equal(env.ORQ_PUERTO_BASE, String(d1.puerto_base));
  assert.equal(env.ORQ_PUERTO_FIN, String(d1.puerto_base + 9));
  assert.match(llamadas(ctx)[0].entrada, new RegExp(`puertos ${d1.puerto_base} a ${d1.puerto_base + 9}`));

  // El reintento conserva el bloque; validar lo recibe.
  orq(ctx, ['delegar', 'implementar', '--continuar', d1.tarea], { entrada: 'z' });
  assert.equal(delegaciones(ctx).at(-1).puerto_base, d1.puerto_base);
  const v = orq(ctx, ['validar', d1.tarea]);
  assert.match(v.salida, new RegExp(`puerto=${d1.puerto_base}`));
});

test('verificar --cuentas: una llamada por ejecutor y dice si falla por créditos', () => {
  const ctx = entorno();
  const ok = orq(ctx, ['verificar', '--cuentas']);
  assert.equal(ok.codigo, 0, ok.salida + ok.error);
  assert.match(ok.salida, /✔ Command Code: la cuenta responde \(deepseek\/deepseek-v4\.1-flash-fast\)/);
  assert.match(ok.salida, /✔ Antigravity: la cuenta responde/);
  assert.match(ok.salida, /2\/2 cuentas OK/);

  const sin = orq(ctx, ['verificar', '--cuentas', '--ejecutor', 'command_code'], { modo: 'sin-creditos' });
  assert.equal(sin.codigo, 1, sin.salida + sin.error);
  assert.match(sin.salida, /✘ Command Code: sin créditos \(deepseek\/deepseek-v4\.1-flash-fast\) — Error: insufficient credits/);
  assert.equal(orq(ctx, ['verificar', '--cuentas', '--guardar']).codigo, 2);
});
