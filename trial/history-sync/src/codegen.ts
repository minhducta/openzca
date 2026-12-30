/**
 * Guard 5: the decoder downloaded from Zalo may ask for `new Function(…)`. The process must run with
 * `--disallow-code-generation-from-strings`, which blocks that everywhere.
 */
export function codegenBlocked(): boolean {
  try {
    new Function("return 1");
    return false;
  } catch (error) {
    return error instanceof EvalError;
  }
}
