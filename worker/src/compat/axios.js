/**
 * The slice of axios the app uses — get/post with params, headers, timeout —
 * implemented on fetch, which is all a Worker has.
 *
 * Errors keep axios's shape (err.response.status / .data, err.code
 * 'ECONNABORTED' on timeout) because describeAxiosError and the source-health
 * tracking branch on exactly those fields.
 */

function buildUrl(url, params) {
    if (!params || !Object.keys(params).length) return url;
    const u = new URL(url);
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) value.forEach(v => u.searchParams.append(key, String(v)));
        else u.searchParams.set(key, String(value));
    }
    return u.toString();
}

function axiosError(message, { code, response, config } = {}) {
    const err = new Error(message);
    err.isAxiosError = true;
    if (code) err.code = code;
    if (response) err.response = response;
    err.config = config;
    return err;
}

async function request(config) {
    const {
        method = 'get',
        url,
        params,
        data,
        headers = {},
        timeout = 0,
        validateStatus = (s) => s >= 200 && s < 300,
        responseType = 'json',
    } = config;

    const target = buildUrl(url, params);
    const init = { method: method.toUpperCase(), headers: { ...headers } };

    if (data !== undefined && data !== null && init.method !== 'GET') {
        if (typeof data === 'string' || data instanceof Uint8Array || data instanceof ArrayBuffer
            || (typeof FormData !== 'undefined' && data instanceof FormData)
            || (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams)) {
            init.body = data;
        } else {
            init.body = JSON.stringify(data);
            if (!Object.keys(init.headers).some(h => h.toLowerCase() === 'content-type')) {
                init.headers['Content-Type'] = 'application/json';
            }
        }
    }

    let timer = null;
    if (timeout > 0) {
        const controller = new AbortController();
        init.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), timeout);
    }

    let res;
    try {
        res = await fetch(target, init);
    } catch (err) {
        if (timer) clearTimeout(timer);
        if (err?.code === 'SUBREQUEST_LIMIT') throw err;
        if (err?.name === 'AbortError') {
            throw axiosError(`timeout of ${timeout}ms exceeded`, { code: 'ECONNABORTED', config });
        }
        throw axiosError(err?.message || 'Network Error', { code: 'ERR_NETWORK', config });
    }

    let body;
    try {
        if (responseType === 'arraybuffer') {
            body = new Uint8Array(await res.arrayBuffer());
        } else {
            const text = await res.text();
            if (responseType === 'text') body = text;
            else {
                try { body = text ? JSON.parse(text) : ''; } catch { body = text; }
            }
        }
    } finally {
        if (timer) clearTimeout(timer);
    }

    const headersObj = {};
    res.headers.forEach((v, k) => { headersObj[k] = v; });
    const response = { status: res.status, statusText: res.statusText, headers: headersObj, data: body, config };

    if (!validateStatus(res.status)) {
        throw axiosError(`Request failed with status code ${res.status}`, {
            code: res.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
            response,
            config,
        });
    }
    return response;
}

const axios = (config) => request(config);
axios.request = request;
axios.get = (url, config = {}) => request({ ...config, url, method: 'get' });
axios.delete = (url, config = {}) => request({ ...config, url, method: 'delete' });
axios.post = (url, data, config = {}) => request({ ...config, url, data, method: 'post' });
axios.put = (url, data, config = {}) => request({ ...config, url, data, method: 'put' });
axios.patch = (url, data, config = {}) => request({ ...config, url, data, method: 'patch' });
axios.isAxiosError = (err) => Boolean(err?.isAxiosError);

export default axios;
