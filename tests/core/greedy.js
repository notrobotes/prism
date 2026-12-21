import { assert } from 'chai';
import { Prism } from '../../src/core/prism.js';
import { simplify } from '../helper/token-stream-transformer.js';

/**
 * @param {object} options
 * @param {Grammar} options.grammar
 * @param {string} options.code
 * @param {any} options.expected
 */
function testTokens ({ grammar, code, expected }) {
	const instance = new Prism();
	instance.languageRegistry.add({ id: 'test', grammar });

	const simpleTokens = simplify(instance.tokenize(code, grammar));

	assert.deepStrictEqual(simpleTokens, expected);
}

/**
 * Makes `pattern` throw after a few searches, so that a matching loop that never ends fails its test at once.
 *
 * @param {RegExp} pattern
 */
function limit (pattern) {
	const { exec } = pattern;
	let searches = 0;
	pattern.exec = function (str) {
		if (++searches > 10) {
			throw new Error(`${pattern} searches again and again`);
		}
		return exec.call(this, str);
	};
	return pattern;
}

describe('Greedy matching', () => {
	it('should correctly handle tokens with the same name', () => {
		testTokens({
			grammar: {
				'comment': [
					/\/\/.*/,
					{
						pattern: /\/\*[\s\S]*?(?:\*\/|$)/,
						greedy: true,
					},
				],
			},
			code: '// /*\n/* comment */',
			expected: [
				['comment', '// /*'],
				['comment', '/* comment */'],
			],
		});
	});

	it('should support patterns with top-level alternatives that do not contain the lookbehind group', () => {
		testTokens({
			grammar: {
				'a': /'[^']*'/,
				'b': {
					// This pattern has 2 top-level alternatives:  foo  and  (^|[^\\])"[^"]*"
					pattern: /foo|(^|[^\\])"[^"]*"/,
					lookbehind: true,
					greedy: true,
				},
			},
			code: 'foo "bar" \'baz\'',
			expected: [
				['b', 'foo'],
				['b', '"bar"'],
				['a', "'baz'"],
			],
		});
	});

	it('should match again the tail of a token that a greedy match cuts', () => {
		// `<'>` cuts the token `'> '`, and `<">` cuts `"> "`.
		// Each tail is text again, together with the text after it, so the quotes pair up from there
		testTokens({
			grammar: {
				'a': {
					pattern: /'[^'\r\n]*'/,
				},
				'b': {
					pattern: /"[^"\r\n]*"/,
					greedy: true,
				},
				'c': {
					pattern: /<[^>\r\n]*>/,
					greedy: true,
				},
			},
			code: `<'> '' ''\n<"> "" ""`,
			expected: [
				['c', "<'>"],
				['a', "''"],
				['a', "''"],

				['c', '<">'],
				['b', '""'],
				['b', '""'],
			],
		});
	});

	it('should make one token for an empty match', () => {
		// `x` can match the empty string before `b` without end, so a second token there would never end the loop
		testTokens({
			grammar: {
				'x': {
					pattern: limit(/a*/),
					inside: {
						'y': /a/,
					},
				},
			},
			code: 'aab',
			expected: [
				[
					'x',
					[
						['y', 'a'],
						['y', 'a'],
					],
				],
				['x', []],
				'b',
			],
		});
	});

	it('should make one token for an empty greedy match', () => {
		// A greedy search from `b` finds the same empty match again
		testTokens({
			grammar: {
				'x': {
					pattern: limit(/(?=b)/g),
					greedy: true,
				},
			},
			code: 'ab',
			expected: ['a', ['x', ''], 'b'],
		});
	});

	it('should make a token right after an empty one', () => {
		// `^b` matches only when the empty token cuts the text before `b`
		testTokens({
			grammar: {
				'x': /^b|(?=b)/,
			},
			code: 'ab',
			expected: ['a', ['x', ''], ['x', 'b']],
		});
	});

	it('should find the next matches after an empty greedy match', () => {
		// The empty `s` after the first `<s>` must not hide the two after it
		testTokens({
			grammar: {
				's': {
					pattern: /(<s>)[^<]*/,
					lookbehind: true,
					greedy: true,
				},
				't': /<s>/,
			},
			code: '<s><s><s>a',
			expected: [
				['t', '<s>'],
				['s', ''],
				['t', '<s>'],
				['s', ''],
				['t', '<s>'],
				['s', 'a'],
			],
		});
	});

	it('should keep a match when a token takes its lookbehind text', () => {
		// `b` is found before `a` takes the text of its lookbehind group. A new search after `a` would not find it
		testTokens({
			grammar: {
				'a': /a/,
				'b': {
					pattern: /(a)b/,
					lookbehind: true,
					greedy: true,
				},
			},
			code: 'xab',
			expected: ['x', ['a', 'a'], ['b', 'b']],
		});
	});

	it('should not start a match before the search start inside a surrogate pair', () => {
		// `escape` ends inside the pair of 😀. A search with the `u` flag from there starts at the pair
		testTokens({
			grammar: {
				'escape': /\\[\s\S]/,
				'emoji': {
					pattern: limit(/\p{Extended_Pictographic}/gu),
					greedy: true,
				},
			},
			code: '\\😀 😀',
			expected: [['escape', '\\\ud83d'], '\ude00 ', ['emoji', '😀']],
		});
	});

	it('should make an empty string only for an empty text', () => {
		const instance = new Prism();
		const grammar = { 'a': /a/ };

		assert.deepStrictEqual(instance.tokenize('', grammar), ['']);
		assert.lengthOf(instance.tokenize('a', grammar), 1);
	});

	it('should not highlight the inside of a match that a greedy match takes', () => {
		// The string starts first, so `//a'` is no comment, and work on its inside is wasted
		let searches = 0;
		const word = /\w+/;
		word.exec = function (str) {
			searches++;
			return RegExp.prototype.exec.call(this, str);
		};

		testTokens({
			grammar: {
				'comment': {
					pattern: /\/\/.*/,
					greedy: true,
					inside: {
						'word': word,
					},
				},
				'string': {
					pattern: /'[^']*'/,
					greedy: true,
				},
			},
			code: `'http://a'`,
			expected: [['string', "'http://a'"]],
		});
		assert.strictEqual(searches, 0);
	});

	it('should search only once for a greedy pattern that finds nothing', () => {
		// Each `a` splits the text, but the first search already covers all of it
		let searches = 0;
		const none = /none/g;
		none.exec = function (str) {
			searches++;
			return RegExp.prototype.exec.call(this, str);
		};

		new Prism().tokenize('b a b a b', {
			'a': /a/,
			'none': {
				pattern: none,
				greedy: true,
			},
		});
		assert.strictEqual(searches, 1);
	});

	it('should not use the call stack for a pattern that finds nothing', () => {
		// Each `brackets` token has the next one inside.
		// The 200 `none` patterns find nothing there, so they must not add a call each
		const grammar = {
			'none': Array.from({ length: 200 }, () => /none/),
			'brackets': {
				pattern: /(\().*(?=\))/,
				lookbehind: true,
			},
		};
		grammar['brackets'].inside = grammar;

		const code = '('.repeat(100) + ')'.repeat(100);
		assert.doesNotThrow(() => new Prism().tokenize(code, grammar));
	});

	it('should always match tokens against the whole text', () => {
		// this is to test for a bug where greedy tokens where matched like non-greedy ones if the token stream ended on
		// a string
		testTokens({
			grammar: {
				'a': /a/,
				'b': {
					pattern: /^b/,
					greedy: true,
				},
			},
			code: 'bab',
			expected: [['b', 'b'], ['a', 'a'], 'b'],
		});
	});

	it('should match a token right after a token that contains an earlier match', () => {
		// The lookbehind group of the second comment needs the closing quote of the string
		testTokens({
			grammar: {
				'comment': {
					pattern: /(^|[^\\])\/\*.*?\*\//,
					lookbehind: true,
					greedy: true,
				},
				'string': {
					pattern: /".*?"/,
					greedy: true,
				},
			},
			code: '"/* a */"/* b */',
			expected: [
				['string', '"/* a */"'],
				['comment', '/* b */'],
			],
		});
	});

	it('should not use the words of a token of an earlier pattern as lookbehind text', () => {
		// `bar` matches first, inside the comment. The last `foo` of the comment must not make a token of `qux`
		testTokens({
			grammar: {
				'comment': {
					pattern: /#.*/,
					greedy: true,
				},
				'name': {
					pattern: /(foo\s+)\w+/,
					lookbehind: true,
					greedy: true,
				},
			},
			code: 'a # foo bar foo\nqux',
			expected: ['a ', ['comment', '# foo bar foo'], '\nqux'],
		});
	});

	it('should not use a token as lookbehind text of the same pattern', () => {
		testTokens({
			grammar: {
				'a': {
					pattern: /(a)a/,
					lookbehind: true,
					greedy: true,
				},
			},
			code: 'aaa',
			expected: ['a', ['a', 'a'], 'a'],
		});
	});

	it('should search again with a sticky pattern at each string', () => {
		testTokens({
			grammar: {
				'b': /b/,
				'a': {
					pattern: /a/y,
					greedy: true,
				},
			},
			code: 'aba',
			expected: [
				['a', 'a'],
				['b', 'b'],
				['a', 'a'],
			],
		});
	});

	it('should split named groups correctly after an earlier token', () => {
		testTokens({
			grammar: {
				'a': /x/,
				'b': {
					pattern: /<(?<name>\w+)>/,
					greedy: true,
				},
			},
			code: 'x <foo>',
			expected: [
				['a', 'x'],
				['b', ['<', ['name', 'foo'], '>']],
			],
		});
	});

	it('issue3052', () => {
		// If a greedy pattern creates an empty token at the end of the string, then this token should be discarded
		testTokens({
			grammar: {
				'oh-no': {
					pattern: /$/,
					greedy: true,
				},
			},
			code: 'foo',
			expected: ['foo'],
		});
	});
});

/** @import { Grammar } from '../../src/types.d.ts'; */
