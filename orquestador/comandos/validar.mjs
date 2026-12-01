// orq validar <tarea> [-- comando ...]
//
// Corre los comandos `validar` del repo (o el comando que pases después de --) en el worktree de la tarea,
// dentro del sandbox, con un temporal propio y sin secretos en el entorno. Es la forma de ejecutar tests,
// builds o scripts sobre código que escribió otro modelo sin darle tus permisos.
//
//   orq validar <tarea>                          los comandos `validar` de .claude/orquestador.yaml
//   orq validar <tarea> -- npm test              un comando (cada argumento se cita para el shell)
//   orq validar <tarea> -- 'npm test && npm run lint'   un solo argumento: se pasa tal cual al shell
//
// No commitea: al terminar deja el worktree como en el último commit. Por eso se niega a correr si el worktree
// ya tiene cambios sin commit (p. ej. un intento que terminó con código 5): los borraría.
// Códigos: 0 todo OK · 1 algo falló · 2 uso (o cambios sin commit) · 5 integridad.

import path from 'node:path';
import { parseArgs } from 'node:util';
import { ErrorOrquestador, SALIDA } from '../lib/registro.mjs';
import { registroEfectivo, rutasLogs, ARCHIVO_REPO } from '../lib/config.mjs';
import { raizRepo, leerJsonl, nuevoId } from '../lib/util.mjs';
import { buscarTarea } from '../lib/tareas.mjs';
import {
  worktreeDeTarea, correrComandos, descartarCambios, cambiosPropios, adquirirLock, liberarLock,
} from '../lib/worktree-tarea.mjs';
import { huellaArchivos, releerHuellaArchivos, compararArchivos } from '../lib/integridad.mjs';

export const AYUDA = [
  'Uso: orq validar <tarea> [opciones] [-- comando ...]',
  '',
  'Corre los comandos `validar` del repo (o el comando pasado después de --) en el worktree de la tarea,',
  'dentro del sandbox, con un temporal propio y sin secretos en el entorno.',
  '',
  'Opciones:',
  '  --timeout MIN   Tiempo límite por comando en minutos (por defecto, timeout_min del registro o 30)',
  '  -h, --help      Muestra esta ayuda',
  '',
  'Ejemplos:',
  '  orq validar <tarea>',
  '  orq validar <tarea> -- npm test',
  "  orq validar <tarea> -- 'npm test && npm run lint'",
  '  orq validar <tarea> --timeout 10 -- npm run e2e',
  '',
  'Corre sobre el último commit de la rama y no commitea: al terminar descarta lo que los comandos dejen',
  'sin ignorar en git. Si el worktree ya tiene cambios sin commit, no corre (los borraría): commitéalos',
  'antes con orq aceptar <tarea> si el usuario los aprobó.',
  'Los comandos reciben ORQ_PUERTO_BASE y ORQ_PUERTO_FIN: el bloque de puertos de la tarea.',
  'Códigos de salida: 0 todo OK · 1 algo falló · 2 uso o cambios sin commit · 5 integridad · 130/143 interrumpido',
  '',
].join('\n');

const USO = "Uso: orq validar <tarea> [--timeout MIN] [-- comando ...]   (sin comando, corre los `validar` del repo)";
const citar = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

export async function ejecutar(argv) {
  const corte = argv.indexOf('--');
  const propios = corte === -1 ? argv : argv.slice(0, corte);
  const pedido = corte === -1 ? null : argv.slice(corte + 1);

  const { values, positionals } = parseArgs({
    args: propios,
    allowPositionals: true,
    options: {
      timeout: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(AYUDA);
    return SALIDA.OK;
  }
  if (positionals.length !== 1 || (pedido && !pedido.length)) throw new ErrorOrquestador(USO);

  let timeoutMin = null;
  if (values.timeout !== undefined) {
    timeoutMin = Number(values.timeout);
    if (!values.timeout.trim() || !Number.isFinite(timeoutMin) || timeoutMin <= 0) {
      throw new ErrorOrquestador('--timeout debe ser un número positivo (en minutos).');
    }
  }

  const raiz = raizRepo();
  const logs = rutasLogs();
  const { registro, repo } = registroEfectivo(raiz);
  const previa = buscarTarea(leerJsonl(logs.jsonl), raiz, positionals[0]);
  if (!previa) throw new ErrorOrquestador(`No hay una tarea "${positionals[0]}" en este repo. orq estado lista las tareas abiertas.`);
  if (!previa.intentos.some((e) => e.worktree)) {
    throw new ErrorOrquestador(`La tarea ${previa.tarea} es de un rol de solo lectura: no tiene worktree que validar.`);
  }
  const wt = worktreeDeTarea(raiz, logs, previa);

  let comandos = repo.validar;
  if (pedido) comandos = [pedido.length === 1 ? pedido[0] : pedido.map(citar).join(' ')];
  if (!comandos.length) throw new ErrorOrquestador(`El repo no declara comandos validar en ${ARCHIVO_REPO}: pásalo después de --.`);

  // Sin una delegación corriendo en paralelo sobre el mismo worktree.
  const lock = adquirirLock(logs, previa.tarea);
  const rutaLog = path.join(logs.salidas, `${nuevoId('validar')}.log`);
  let resultados;
  let restos;
  let antes;
  try {
    // Al terminar se descarta todo lo que no esté commiteado: si ya había cambios, se perderían.
    const pendientes = cambiosPropios(wt);
    if (pendientes.length) {
      const lista = pendientes.map((c) => c.ruta);
      throw new ErrorOrquestador(
        `El worktree de la tarea ${previa.tarea} tiene ${lista.length} cambio(s) sin commit: ` +
          `${lista.length > 8 ? `${lista.slice(0, 8).join(', ')} y ${lista.length - 8} más` : lista.join(', ')}.\n` +
          'orq validar deja el worktree como en el último commit al terminar, así que los borraría; no se ejecutó nada.\n' +
          `Si son el trabajo de un intento que terminó sin commit (p. ej. código 5) y el usuario confirmó que es un falso positivo: orq aceptar ${previa.tarea}.\n` +
          `Si no los quieres, descártalos tú en ${wt.ruta}.`,
      );
    }

    const timeoutMs = (timeoutMin ?? registro.command_code?.timeout_min ?? 30) * 60 * 1000;
    antes = huellaArchivos(raiz, wt.ruta);
    resultados = await correrComandos(registro, comandos, { wt, raiz, rutaLog, timeoutMs });
    restos = descartarCambios(wt);
  } finally {
    liberarLock(lock);
  }
  const { criticas, alertas } = compararArchivos(antes, releerHuellaArchivos(antes), {
    sandboxActivo: Boolean(resultados[0]?.sandbox),
  });
  const interrumpida = resultados.find((r) => r.interrumpida)?.interrumpida ?? null;

  const lineas = [`worktree: ${wt.ruta} (rama ${wt.rama}) · sandbox: ${resultados[0]?.sandbox ?? 'ninguno'}`];
  for (const r of resultados) {
    const motivo = r.interrumpida ? ` (interrumpido: ${r.interrumpida})` : (r.timeout ? ' (timeout)' : '');
    lineas.push(`${r.codigo === 0 ? '✔' : '✘'} ${r.comando} — código ${r.codigo}${motivo}, ${(r.duracion_ms / 1000).toFixed(1)} s`);
    lineas.push(...r.cola.map((l) => `    ${l}`));
  }
  if (restos.length) lineas.push(`aviso: quedaron cambios que git no ignora y se descartaron: ${restos.join(', ')}`);
  if (interrumpida) lineas.push(`aviso: validación interrumpida (${interrumpida}).`);
  if (alertas.length) lineas.push(`alertas:\n  - ${alertas.join('\n  - ')}`);
  if (criticas.length) lineas.push(`⚠ INTEGRIDAD: detente y avisa al usuario.\n  - ${criticas.join('\n  - ')}`);
  lineas.push(`log completo: ${rutaLog}`);
  process.stdout.write(`${lineas.join('\n')}\n`);
  if (criticas.length) return SALIDA.INTEGRIDAD;
  if (interrumpida) return interrumpida === 'SIGINT' ? 130 : 143;
  return resultados.every((r) => r.codigo === 0) ? SALIDA.OK : 1;
}
