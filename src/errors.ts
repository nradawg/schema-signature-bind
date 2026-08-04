/**
 * One error type for the whole module, with a machine readable code.
 *
 * Every failure here is a refusal to guess. The codes exist because a bad tool
 * schema, an unreadable function, and a bad arguments object have completely
 * different remedies, and a caller that cannot tell them apart will retry the
 * wrong one.
 */
export type BindErrorCode =
  | 'notAFunction' | 'unreadableSource' | 'destructuredParameter' | 'arityMismatch'
  | 'badSchema' | 'unknownProperty' | 'unboundParameter' | 'defaultConflict'
  | 'injection' | 'fingerprintMismatch' | 'badArguments' | 'missingRequired'
  | 'unknownArgument' | 'restNotArray';

export class SignatureBindError extends Error {
  constructor(
    message: string,
    readonly code: BindErrorCode,
  ) {
    super(message);
    this.name = 'SignatureBindError';
  }
}
