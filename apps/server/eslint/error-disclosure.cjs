// Error disclosure (third review T2 / B2): an HTTP answer never carries the
// text or the object of an error we caught. Upstream errors name the RPC
// endpoint (provider keys live in its URL path), the SQL, file paths and stack
// frames. Throw an exception with OUR message (or rethrow / let it bubble: the
// global AllExceptionFilter answers a 500 with a correlation id and logs the
// detail with URLs redacted).
//
// Exported as `no-restricted-syntax` entries for apps/server/.eslintrc.cjs:
//
//   const ERROR_DISCLOSURE = require('./eslint/error-disclosure.cjs');
//   'no-restricted-syntax': ['error', ..., ...ERROR_DISCLOSURE]
//
// What counts as "a caught error":
//   - anything read inside a `catch (x) { … }` clause or a `.catch((x) => …)`
//     callback: member reads `.message/.stack/.response/.reason/.data/.body/
//     .sql/.cause/.error/.errors/.original/.parent` of anything, and the
//     catch binding itself (the clause's param name, per common name below);
//   - anywhere: `<errName>.message` etc. and a bare `<errName>` where errName
//     looks like an error binding (e, err, error, ex, exc, exception, cause,
//     reason, *Error, *Err).

const MESSAGE = 'Do not put a caught error (its message, response, stack, or the object) into an HTTP exception or a response: throw an exception with our own message, or rethrow and let the global AllExceptionFilter answer (generic 500 + correlation id; detail only in the redacted log). Third review T2 / B2.';

const EXCEPTION = "NewExpression[callee.name=/Exception$/]";
const ERR_NAME = '/^(e|e2|err|err2|error|error2|ex|exc|exception|cause|reason|\\w+Error|\\w+Err)$/';
const ERR_FIELD = '/^(message|stack|response|reason|data|body|sql|cause|error|errors|original|parent|detail)$/';
// the two places a caught error is bound
const IN_CATCH = [
  'CatchClause',
  "CallExpression[callee.property.name='catch'] > :function",
];
// common catch-binding names, matched against the clause's own param name
const CATCH_PARAM_NAMES = ['e', 'err', 'error', 'ex', 'exc', 'exception', 'cause', 'reason', 'err2', 'e2', 'error2', 'caught', 'failure', 'problem'];

const entries = [];
const add = (selector) => entries.push({ selector, message: MESSAGE });

// 1. new XxxException(...) built from a caught error
for (const scope of IN_CATCH) {
  // any `.message` / `.response` / … read in the arguments (also inside a
  // template literal or an object literal argument)
  add(`${scope} ${EXCEPTION} MemberExpression[property.name=${ERR_FIELD}]`);
}
for (const name of CATCH_PARAM_NAMES) {
  // the catch binding itself, anywhere in the arguments: new HttpException(err, 500),
  // `${err}`, { cause: err } (`new X('msg', 400, { cause: err })` is the
  // documented Nest way to keep a cause: it is not serialised, so allowed)
  add(`CatchClause[param.name='${name}'] ${EXCEPTION} Identifier[name='${name}']:not(Property[key.name='cause'] > Identifier)`);
  add(`CallExpression[callee.property.name='catch'] > :function[params.0.name='${name}'] ${EXCEPTION} Identifier[name='${name}']:not(Property[key.name='cause'] > Identifier)`);
}
// anywhere: new HttpException(error.message …), new HttpException(err, …)
add(`${EXCEPTION} MemberExpression[object.name=${ERR_NAME}][property.name=${ERR_FIELD}]`);
add(`${EXCEPTION} > Identifier.arguments[name=${ERR_NAME}]`);
add(`${EXCEPTION} TemplateLiteral > Identifier.expressions[name=${ERR_NAME}]`);

// 2. a caught error returned or serialised as (part of) a response
// return { error: e } / return { …, message: err.message } / return e
for (const name of CATCH_PARAM_NAMES) {
  for (const scope of [`CatchClause[param.name='${name}']`, `CallExpression[callee.property.name='catch'] > :function[params.0.name='${name}']`]) {
    add(`${scope} ReturnStatement > Identifier.argument[name='${name}']`);
    add(`${scope} ReturnStatement ObjectExpression > Property > Identifier.value[name='${name}']`);
    add(`${scope} ReturnStatement ObjectExpression > Property > MemberExpression.value[object.name='${name}'][property.name=${ERR_FIELD}]`);
    // an arrow callback whose body IS the value: .catch((e) => ({ error: e }))
    add(`${scope} > ObjectExpression > Property > Identifier.value[name='${name}']`);
    // collected into a result list: result.push({ chainName, error: e })
    // (the poller-status route of the baseline did exactly this)
    add(`${scope} CallExpression[callee.property.name='push'] > ObjectExpression.arguments > Property > Identifier.value[name='${name}']`);
    add(`${scope} CallExpression[callee.property.name='push'] > ObjectExpression.arguments > Property > MemberExpression.value[object.name='${name}'][property.name=${ERR_FIELD}]`);
  }
}
// res.json(e) / res.send(err.message) / res.status(500).json({ error: e }) / reply.send(e)
const SEND = "CallExpression[callee.property.name=/^(json|send|end|write|jsonp)$/]";
add(`${SEND} > Identifier.arguments[name=${ERR_NAME}]`);
add(`${SEND} > MemberExpression.arguments[object.name=${ERR_NAME}][property.name=${ERR_FIELD}]`);
add(`${SEND} > ObjectExpression.arguments Property > Identifier.value[name=${ERR_NAME}]`);
add(`${SEND} > ObjectExpression.arguments Property > MemberExpression.value[object.name=${ERR_NAME}][property.name=${ERR_FIELD}]`);

// 3. review 4 (U1, B1): `POST orders/certification` answered 200 with the
// raw caught exception in `result.debug` — a success body, which the rules
// above (exception arguments, `return { error: e }`) did not look at.
const DEBUG_MESSAGE =
  'No `debug` field (review 4 U1): an answer carries our own fields only; the detail of a failure goes to the log (Logger, redacted) or the error is thrown to the global AllExceptionFilter. SimpleException.fail({ debug }) put it into the response body.';
// any object with a `debug` field that is not a logger method ({ debug: () => … })
entries.push({
  selector: "Property[key.name='debug'][value.type!=/^(FunctionExpression|ArrowFunctionExpression)$/]",
  message: DEBUG_MESSAGE,
});
// x.debug = …, x.debug += …
entries.push({
  selector: "AssignmentExpression > MemberExpression.left[property.name='debug']",
  message: DEBUG_MESSAGE,
});
// SimpleException.fail({ debug … }) (explicitly, in case the field is spread in)
entries.push({
  selector: "CallExpression[callee.object.name='SimpleException'][callee.property.name='fail'] > ObjectExpression.arguments > SpreadElement",
  message: DEBUG_MESSAGE,
});

// Fields of an object that is (or becomes part of) an answer. A caught error
// assigned to one of them inside a catch (`result.error = e`,
// `result.message += e.message`) ends in a response or a cached value.
const RESULT_FIELD = '/^(debug|error|errors|err|message|reason|detail|details|stack|cause|failure|exception)$/';
// what a log call or an exception's `cause` may hold (not an answer)
const NOT_LOG_OR_CAUSE = ":not(CallExpression[callee.property.name=/^(log|debug|verbose|info|warn|error|fatal)$/] *):not(Property[key.name='cause'] *)";
for (const name of CATCH_PARAM_NAMES) {
  for (const scope of [`CatchClause[param.name='${name}']`, `CallExpression[callee.property.name='catch'] > :function[params.0.name='${name}']`]) {
    const assign = `${scope} AssignmentExpression[left.type='MemberExpression'][left.object.type!='ThisExpression'][left.property.name=${RESULT_FIELD}]`;
    // result.error = e / result.debug = err.message
    add(`${assign} > Identifier.right[name='${name}']`);
    add(`${assign} > MemberExpression.right[object.name='${name}'][property.name=${ERR_FIELD}]`);
    // result.debug += `… ${e.message}` / `… ${e}`
    add(`${assign} > TemplateLiteral.right > Identifier.expressions[name='${name}']`);
    add(`${assign} > TemplateLiteral.right > MemberExpression.expressions[object.name='${name}'][property.name=${ERR_FIELD}]`);
    // { ...e } / { detail: e } in any object literal built in the catch, other
    // than a log call's argument or an exception's `cause`
    add(`${scope} ObjectExpression${NOT_LOG_OR_CAUSE} > SpreadElement > Identifier.argument[name='${name}']`);
    add(`${scope} ObjectExpression${NOT_LOG_OR_CAUSE} > Property[key.name=${RESULT_FIELD}] > MemberExpression.value[object.name='${name}'][property.name=/^(stack|response|sql|original|parent|body)$/]`);
  }
}

module.exports = entries;
