import { Token } from '../classes/token.js';
import singleton from '../prism.js';
import { tokenize } from './tokenize.js';
import { resolve, tokenizeByNamedGroups } from './util.js';

/**
 * Matches the patterns of `grammar` against `text`, in order.
 *
 * @this {Prism}
 * @param {string} text
 * @param {GrammarTokens} grammar
 * @returns {TokenStream}
 */
export function _matchGrammar (text, grammar) {
	const prism = this ?? singleton;

	// @ts-ignore
	grammar = resolve.call(prism, grammar);

	/** @type {Matcher[]} */
	const matchers = [];

	for (const token in grammar) {
		const tokenValue = grammar[token];
		if (
			!grammar.hasOwnProperty(token) ||
			token.startsWith('$') ||
			!tokenValue ||
			typeof tokenValue === 'function' // functional tokens ($inside for now) are handled in `matchRest`, and we should ignore them in all other cases
		) {
			continue;
		}

		const patterns = Array.isArray(tokenValue) ? tokenValue : [tokenValue];

		for (let j = 0; j < patterns.length; ++j) {
			const grammarToken = toGrammarToken(patterns[j]);
			let { pattern, lookbehind = false, greedy = false, alias, inside } = grammarToken;
			const insideGrammar = resolve.call(prism, inside);

			let flagsToAdd = '';

			if (greedy && !pattern.global) {
				// Without the global flag, lastIndex won't work
				flagsToAdd += 'g';
			}

			if (pattern.source?.includes('(?<') && pattern.hasIndices === false) {
				// Has named groups, we need to be able to capture their indices
				flagsToAdd += 'd';
			}

			if (flagsToAdd) {
				grammarToken.pattern = pattern = RegExp(pattern.source, pattern.flags + flagsToAdd);
			}

			// Field by field, because a spread makes matching slower
			matchers.push({
				token,
				pattern,
				lookbehind,
				greedy,
				alias,
				insideGrammar,
				match: undefined,
			});
		}
	}

	/** @type {TokenStream} */
	const tokenList = [];
	matchRest.call(prism, text, tokenList, matchers, 0, 0, text.length);

	return tokenList;
}

/**
 * Matches `matchers[index]` and all later patterns against the text from `pos` to `end`.
 *
 * Later patterns get the text before a match first, because a greedy one can match across the start of that match.
 * Then the match makes no token, and its pattern searches again after the greedy match.
 * So no token has to be removed later. For example, in `'http://a'`, a comment pattern finds `//a'`,
 * but a greedy string pattern gets `'http:` first and matches the whole string.
 *
 * @this {Prism}
 * @param {string} text
 * @param {TokenStream} tokenList
 * @param {Matcher[]} matchers All patterns of the grammar, in order
 * @param {number} index
 * @param {number} pos
 * @param {number} end
 * @returns {number} Where the matched text ends. A greedy match can end past `end`
 */
function matchRest (text, tokenList, matchers, index, pos, end) {
	const prism = this;
	let str = text.slice(pos, end);

	for (; index < matchers.length; index++) {
		const matcher = matchers[index];
		const { token, pattern, lookbehind, greedy, alias, insideGrammar } = matcher;
		let empty = -1;

		while (true) {
			const match = greedy
				? matchGreedy(matcher, pos, text)
				: matchPattern(pattern, 0, str, lookbehind);
			if (!match) {
				break;
			}

			// A greedy match ran on the whole text, so its index stays absolute.
			// `tokenizeByNamedGroups` needs that to read the absolute `match.indices`.
			const start = greedy ? match.index : pos + match.index;

			// A greedy match past `end` starts in text that another call matches.
			// An empty match repeats right after its own token, so without a stop the loop never ends
			if ((greedy && start >= end) || (!match[0] && start === empty)) {
				break;
			}

			if (start > pos) {
				pos = matchRest.call(prism, text, tokenList, matchers, index + 1, pos, start);
			}

			// If `pos` is past `start`, a greedy match took the start of this match
			if (pos === start) {
				const matchStr = match[0];

				/** @type {TokenStream | string} */
				let content = matchStr;

				const byGroups = match.groups ? tokenizeByNamedGroups(match) : null;
				if (byGroups?.some(arg => typeof arg === 'object')) {
					content = byGroups
						.map(arg => {
							let content = typeof arg === 'string' ? arg : arg.content;
							const type = typeof arg === 'string' ? undefined : arg.type;

							if (insideGrammar) {
								let localInsideGrammar = type ? insideGrammar[type] : insideGrammar;

								if (typeof localInsideGrammar === 'function') {
									// Late resolving
									localInsideGrammar = resolve.call(
										prism,
										localInsideGrammar(match.groups)
									);
								}

								if (localInsideGrammar) {
									// @ts-ignore
									content = tokenize.call(prism, content, localInsideGrammar);
								}
							}

							return typeof arg === 'object' && arg.type
								? new Token(arg.type, content)
								: content;
						})
						.flat(); // Flatten tokens like ['foo']
				}
				else if (insideGrammar) {
					// @ts-ignore
					content = tokenize.call(prism, content, insideGrammar);
				}

				const wrapped = new Token(token, content, alias, matchStr);
				tokenList.push(wrapped);

				pos += matchStr.length;
				if (!matchStr) {
					empty = pos;
					// Otherwise `matchGreedy` returns this match again, the loop stops, and later matches are lost.
					// In Smarty, `{literal}{/literal}{literal}{$a}{/literal}` then highlights `{$a}` as a variable
					matcher.match = undefined;
				}
			}

			if (pos >= end) {
				return pos;
			}
			str = text.slice(pos, end);
		}
	}

	tokenList.push(str);
	return end;
}

/**
 * Finds the first match of a greedy pattern at or after `pos`.
 *
 * The last match is reused while it starts at or after `pos`. This saves a search.
 * A new search can also miss that match when a token already has its lookbehind text:
 * `/(a)b/` finds `b` in `xab` from 0, but not from 2.
 *
 * If the last match ends before `pos`, the search starts one character before `pos`, so that a lookbehind group
 * can use the end of the token there, such as the closing quote before a comment. It must not use more of the token:
 * in `a; // new object of this type`, the word `type` would make a class name of the next line.
 *
 * @param {Matcher} matcher
 * @param {number} pos
 * @param {string} text
 */
function matchGreedy (matcher, pos, text) {
	const { pattern, lookbehind } = matcher;
	// A sticky pattern matches only where the search starts, so its last result says nothing about `pos`
	let match = pattern.sticky ? undefined : matcher.match;
	let from = match && match.index + match[0].length < pos ? pos - 1 : pos;

	while (match === undefined || (match && match.index < pos)) {
		// `from` always grows. From inside a surrogate pair, a `u` pattern matches at the start of the pair again and again
		match = matchPattern(pattern, from++, text, lookbehind);
	}

	matcher.match = match;
	return match;
}

/**
 * @param {RegExp} pattern
 * @param {number} pos
 * @param {string} text
 * @param {boolean} lookbehind
 */
function matchPattern (pattern, pos, text, lookbehind) {
	pattern.lastIndex = pos;
	const match = pattern.exec(text);
	if (match && lookbehind && match[1]) {
		// change the match to remove the text matched by the Prism lookbehind group
		const lookbehindLength = match[1].length;
		match.index += lookbehindLength;
		match[0] = match[0].slice(lookbehindLength);
	}
	return match;
}

/**
 * @param {GrammarToken | RegExpLike} pattern
 * @returns {GrammarToken}
 */
function toGrammarToken (pattern) {
	if (!pattern.pattern) {
		return { pattern };
	}
	else {
		return pattern;
	}
}

/**
 * @typedef {object} Matcher A pattern of the grammar, with the name of its token and its last match
 * @property {string} token
 * @property {RegExp} pattern
 * @property {boolean} lookbehind
 * @property {boolean} greedy
 * @property {GrammarToken['alias']} alias
 * @property {Grammar | Function | undefined} insideGrammar
 * @property {RegExpExecArray | null | undefined} match The last match of a greedy pattern, `null` if there are no more
 */

/**
 * @import { Prism } from '../prism.js';
 * @import { Grammar, GrammarToken, GrammarTokens, TokenStream, RegExpLike } from '../../types.d.ts';
 */
