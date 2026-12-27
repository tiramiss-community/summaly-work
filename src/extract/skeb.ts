import { Cookie, CookieJar } from 'tough-cookie';

// RFC 6265 §4.1.1. The jar accepts malformed pairs, and Cookie.validate() rejects empty and quoted values.
const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/;
const COOKIE_OCTETS = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function validPair({ key, value }: Cookie): boolean {
	return COOKIE_NAME.test(key) && COOKIE_OCTETS.test(value.replace(/^"(.*)"$/, '$1'));
}

/** Skeb can ask for an immediate retry with the cookies from its 429 response (misskey-dev/summaly#28). */
export function skebRetryCookie(url: URL, setCookie: string[]): string | undefined {
	if (url.origin !== 'https://skeb.jp') {
		return undefined;
	}

	// Keep the jar local to this response, including when summaries share a connection.
	const jar = new CookieJar();

	for (const header of setCookie) {
		const cookie = Cookie.parse(header);

		// An invalid pair must not overwrite a valid cookie with the same name and scope.
		if (cookie && validPair(cookie)) {
			jar.setCookieSync(cookie, url.href, { ignoreError: true });
		}
	}

	return jar.getCookieStringSync(url.href);
}
