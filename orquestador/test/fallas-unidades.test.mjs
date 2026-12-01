// Unidades de las correcciones del informe: configuración de git leída sin git, huella de .git/config con las
// claves de VS Code, fallas de infraestructura, siguiente modelo permitido e instantáneas del worktree.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parsearConfigGit, diferenciaClaves, claveEjecuta, ejecutablesConfigRepo, lineaBaseEjecutable, gitdirDeWorktree,
} from '../lib/config-git.mjs';
import { huellaArchivos, releerHuellaArchivos, compararArchivos } from '../lib/integridad.mjs';
import { detectarFallaInfra, siguienteModelo, exclusionesDeTarea } from '../lib/infra.mjs';
import { instantaneaArbol, diferenciaInstantaneas } from '../lib/instantanea.mjs';
import { resumirTareas, buscarTarea } from '../lib/tareas.mjs';
import { construirPrompt } from '../lib/registro.mjs';

const temporales = [];
const temp = (prefijo) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefijo)));
  temporales.push(d);
  return d;
};
after(() => temporales.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function repoGit() {
  const dir = temp('orq-fu-');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

test('parsearConfigGit: secciones, subsecciones, comillas, comentarios y continuación', () => {
  const e = parsearConfigGit([
    '[core]',
    '\tbare = false # comentario',
    '[branch "Main"]',
    '\tremote = origin',
    '[filter "x"]',
    '\tclean = "sh -c \\"cat\\"" ; otro comentario',
    '\tsmudge = a \\',
    '  b',
    '[alias] st = status',
    '\tflag',
  ].join('\n'));
  const mapa = Object.fromEntries(e.map((x) => [x.clave, x.valor]));
  assert.equal(mapa['core.bare'], 'false');
  assert.equal(mapa['branch.Main.remote'], 'origin');
  assert.equal(mapa['filter.x.clean'], 'sh -c "cat"');
  assert.equal(mapa['filter.x.smudge'], 'a   b', 'como git: conserva los espacios de la continuación');
  assert.equal(mapa['alias.st'], 'status');
  assert.equal(mapa['alias.flag'], null);
  assert.deepEqual(diferenciaClaves(e, [...e.filter((x) => x.clave !== 'core.bare'), { clave: 'alias.st', valor: 'log' }]).sort(),
    ['-core.bare', '~alias.st'].sort());
});

test('claveEjecuta: filtros, textconv, hooks y alias con "!", no claves inocuas', () => {
  for (const [clave, valor] of [
    ['filter.lfs.clean', 'git-lfs clean'], ['diff.x.textconv', 'cat'], ['core.hookspath', '.husky'], ['core.fsmonitor', 'x'],
    ['include.path', '~/otro'], ['includeif.gitdir:~/x.path', 'y'], ['alias.x', '!rm -rf /'], ['hook.pre-commit.command', 'x'],
  ]) assert.ok(claveEjecuta({ clave, valor }), clave);
  for (const [clave, valor] of [
    ['alias.st', 'status'], ['branch.main.vscode-merge-base', 'origin/main'], ['remote.origin.url', 'git@x'], ['user.name', 'x'],
  ]) assert.ok(!claveEjecuta({ clave, valor }), clave);
});

test('ejecutablesConfigRepo sigue include.path y la línea base cuenta los hooks instalados', () => {
  const repo = repoGit();
  const comun = path.join(repo, '.git');
  fs.writeFileSync(path.join(repo, 'extra.cfg'), '[diff "x"]\n\ttextconv = cat\n');
  fs.appendFileSync(path.join(comun, 'config'), '[include]\n\tpath = ../extra.cfg\n[branch "a"]\n\tvscode-merge-base = origin/main\n');
  const claves = ejecutablesConfigRepo(comun).map((e) => e.clave);
  assert.deepEqual(claves, ['include.path', 'diff.x.textconv']);
  fs.writeFileSync(path.join(comun, 'hooks', 'pre-commit'), '#!/bin/sh\n');
  assert.deepEqual(lineaBaseEjecutable(comun).hooks, ['pre-commit']);
});

test('huella de .git/config: ignora vscode-merge-base (y su sección vacía) pero no un filtro plantado', () => {
  const repo = repoGit();
  const config = path.join(repo, '.git', 'config');
  const antes = huellaArchivos(repo, null);
  const comparar = () => compararArchivos(antes, releerHuellaArchivos(antes));

  fs.appendFileSync(config, '[branch "delegar/x"]\n\tvscode-merge-base = origin/main\n');
  assert.deepEqual(comparar().criticas, []);
  fs.appendFileSync(config, '[branch "main"]\n\tvscode-merge-base = origin/main\n');
  assert.deepEqual(comparar().criticas, []);

  fs.appendFileSync(config, '[filter "x"]\n\tclean = sh -c "touch /tmp/x"\n');
  const r = comparar();
  assert.equal(r.gitComprometido, true);
  assert.match(r.criticas.join(' '), /claves: \+filter\.x\.clean\)/);
  assert.doesNotMatch(r.criticas.join(' '), /vscode/, 'no nombra las claves de VS Code');
});

test('detectarFallaInfra: créditos, autenticación y cuota; no confunde un error del modelo', () => {
  assert.equal(detectarFallaInfra({ ejecutor: 'command_code', codigo: 1, stderr: 'Error: insufficient credits' }).tipo, 'creditos');
  assert.equal(detectarFallaInfra({ ejecutor: 'command_code', codigo: 1, stderr: 'You are not logged in. Run cmd login' }).alcance, 'ejecutor');
  assert.equal(detectarFallaInfra({ ejecutor: 'antigravity', codigo: 1, error: 'estado ERROR: RESOURCE_EXHAUSTED' }).tipo, 'cuota');
  assert.equal(detectarFallaInfra({ ejecutor: 'antigravity', codigo: 1, error: 'estado ERROR: RESOURCE_EXHAUSTED' }).alcance, 'modelo');
  // Códigos propios de Command Code: 3 autenticación, 5 rate limit.
  assert.equal(detectarFallaInfra({ ejecutor: 'command_code', codigo: 3, stderr: 'algo' }).tipo, 'autenticacion');
  assert.equal(detectarFallaInfra({ ejecutor: 'command_code', codigo: 5 }).tipo, 'cuota');
  assert.equal(detectarFallaInfra({ ejecutor: 'antigravity', codigo: 5, stderr: 'algo' }), null);
  assert.equal(detectarFallaInfra({ ejecutor: 'command_code', codigo: 1, stderr: 'TypeError: x is undefined' }), null);
});

function registroPrueba() {
  const m = (ejecutor) => ({ ejecutor, estado: 'activo', permisos: 'escritura', repos_sensibles: 'prohibido', efforts_aceptados: ['low'] });
  return {
    command_code: { bin: process.execPath }, antigravity: { bin: process.execPath, permitir_cuenta_personal: true },
    models: { 'cc/a': m('command_code'), 'ag/b': m('antigravity'), 'ag/c': m('antigravity'), 'cc/d': m('command_code') },
    roles: { r: { primario: 'cc/a', permitidos: ['cc/a', 'ag/b', 'ag/c', 'cc/d'] } },
  };
}

test('siguienteModelo: orden de permitidos, salta lo que falló y da la vuelta', () => {
  const reg = registroPrueba();
  assert.equal(siguienteModelo(reg, 'r', { actual: 'cc/a' }), 'ag/b');
  assert.equal(siguienteModelo(reg, 'r', { actual: 'cc/a', excluirEjecutores: ['antigravity'] }), 'cc/d');
  assert.equal(siguienteModelo(reg, 'r', { actual: 'ag/c', excluirModelos: ['cc/d'] }), 'cc/a');
  assert.equal(siguienteModelo(reg, 'r', { actual: 'cc/a', excluirEjecutores: ['command_code', 'antigravity'] }), null);
  reg.models['ag/b'].estado = 'retirado';
  assert.equal(siguienteModelo(reg, 'r', { actual: 'cc/a' }), 'ag/c');
  reg.repo = { sensible: true };
  assert.equal(siguienteModelo(reg, 'r', { actual: 'cc/a' }), null, 'en un repo sensible solo modelos permitidos');
});

test('tareas: las fallas de infraestructura no cuentan como intento', () => {
  const base = { tipo: 'delegacion', raiz: '/r', rol: 'implementar', tarea: 't1' };
  const ev = [
    { ...base, id: 't1', fecha: '2026-12-01T10:00:00Z', intento: 1, ejecutor: 'command_code', modelo: 'cc/a', falla_infra: { tipo: 'creditos', alcance: 'ejecutor' } },
    { ...base, id: 't1-b', fecha: '2026-12-01T10:01:00Z', intento: 1, ejecutor: 'antigravity', modelo: 'ag/b', falla_infra: { tipo: 'cuota', alcance: 'modelo' } },
  ];
  const [t] = resumirTareas(ev);
  assert.equal(t.intentos, 0);
  assert.equal(t.fallas_infra, 2);
  const previa = buscarTarea(ev, '/r', 't1');
  assert.equal(previa.validos.length, 0);
  assert.deepEqual(exclusionesDeTarea(previa.intentos), { excluirEjecutores: ['command_code'], excluirModelos: ['ag/b'] });
  ev.push({ ...base, id: 't1-c', fecha: '2026-12-01T10:02:00Z', intento: 1, ejecutor: 'antigravity', modelo: 'ag/c' });
  assert.equal(resumirTareas(ev)[0].intentos, 1);
  assert.deepEqual(exclusionesDeTarea(buscarTarea(ev, '/r', 't1').intentos), { excluirEjecutores: [], excluirModelos: [] });
});

test('instantánea del worktree: altas, cambios y bajas sin git; no recorre .git ni node_modules', () => {
  const dir = temp('orq-inst-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: x');
  const antes = instantaneaArbol(dir);
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'aa');
  fs.rmSync(path.join(dir, 'b.txt'));
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'y.js'), 'y');
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: otro');
  fs.writeFileSync(path.join(dir, 'preparar.lock'), '');
  assert.deepEqual(diferenciaInstantaneas(antes, instantaneaArbol(dir), { excluir: ['preparar.lock'] }), ['b.txt', 'c.txt', 'src/a.js']);
});

test('gitdirDeWorktree lee el archivo .git sin ejecutar git', () => {
  const dir = temp('orq-gd-');
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /repo/.git/worktrees/t1\n');
  assert.equal(gitdirDeWorktree(dir), '/repo/.git/worktrees/t1');
  assert.equal(gitdirDeWorktree(path.join(dir, 'no')), null);
});

test('construirPrompt indica el bloque de puertos solo a roles de escritura', () => {
  const res = { rol: 'implementar', intento: 1, max_intentos: 2, yolo: true };
  assert.match(construirPrompt(res, 'x', { puertoBase: 20010 }), /puertos 20010 a 20019 \(variables de entorno ORQ_PUERTO_BASE y ORQ_PUERTO_FIN\)/);
  assert.doesNotMatch(construirPrompt(res, 'x'), /ORQ_PUERTO_BASE/);
  assert.doesNotMatch(construirPrompt({ ...res, yolo: false }, 'x', { puertoBase: 20010 }), /ORQ_PUERTO_BASE/);
});
