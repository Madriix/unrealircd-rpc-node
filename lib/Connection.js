const WebSocket = require('ws');
const ServerBan = require('../lib/ServerBan');
const Rpc = require('../lib/Rpc');
const ServerBanException = require('../lib/ServerBanException');
const Channel = require('../lib/Channel');
const Log = require('../lib/Log');
const NameBan = require('../lib/NameBan');
const Server = require('../lib/Server');
const Spamfilter = require('../lib/Spamfilter');
const Stats = require('../lib/Stats');
const User = require('../lib/User');
const Whowas = require('../lib/Whowas');
const Message = require('../lib/Message');
const SecurityGroup = require('../lib/SecurityGroup');

class Connection {
    constructor(uri, options = {}) {
        const wsOptions = {};

        const context = options.context || {};

        if (options.tls_verify === false) {
            context.ssl = context.ssl || {};
            context.ssl.verify_peer = false;
            context.ssl.verify_peer_name = false;

            wsOptions.rejectUnauthorized = false;
        }

        this.connection = new WebSocket(uri, wsOptions);

        this.errno = 0;
        this.error = null;

        // Pending RPC requests, indexed by their ID.
        this.pendingRequests = new Map();

        // Messages waiting to be consumed by eventloop().
        this.messageQueue = [];

        // Eventloop waiting callbacks.
        this.eventloopWaiters = [];

        this.closed = false;

        this.connection.on('open', () => {
            if (options.issuer) {
                this.connection.send(JSON.stringify({
                    type: 'rpc.set_issuer',
                    name: options.issuer,
                }));
            } else {
                this.connection.send(JSON.stringify({
                    type: 'ping',
                }));
            }
        });

        // Centralized message handler.
        this.connection.on('message', (data) => {
            this.handleMessage(data);
        });

        this.connection.on('error', (error) => {
            for (const [id, request] of this.pendingRequests) {
                clearTimeout(request.timeout);
                request.reject(error);
            }

            this.pendingRequests.clear();

            while (this.eventloopWaiters.length > 0) {
                const waiter = this.eventloopWaiters.shift();
                clearTimeout(waiter.timeout);
                waiter.reject(error);
            }
        });

        this.connection.on('close', () => {
            this.closed = true;

            const error = new Error('WebSocket connection closed.');

            for (const [id, request] of this.pendingRequests) {
                clearTimeout(request.timeout);
                request.reject(error);
            }

            this.pendingRequests.clear();

            while (this.eventloopWaiters.length > 0) {
                const waiter = this.eventloopWaiters.shift();
                clearTimeout(waiter.timeout);
                waiter.reject(error);
            }
        });
    }

    /**
     * Centralized WebSocket message handler.
     */
    handleMessage(data) {
        let reply;

        try {
            reply = JSON.parse(data.toString());
        } catch (error) {
            return;
        }

        // RPC response.
        if (reply.id !== undefined && reply.id !== null) {
            const request = this.pendingRequests.get(reply.id);

            if (request) {
                clearTimeout(request.timeout);
                this.pendingRequests.delete(reply.id);

                if (Object.prototype.hasOwnProperty.call(reply, 'result')) {
                    this.errno = 0;
                    this.error = null;

                    request.resolve(reply.result);
                    return;
                }

                if (Object.prototype.hasOwnProperty.call(reply, 'error')) {
                    this.errno = reply.error.code;
                    this.error = reply.error.message;

                    request.reject(false);
                    return;
                }

                request.reject(new Error(
                    'Invalid JSON-RPC data from UnrealIRCd: not an error and not a result.'
                ));

                return;
            }
        }

        // Message not associated with a pending RPC request.
        this.dispatchEventloopMessage(reply);
    }

    /**
     * Dispatch a message to an eventloop waiter or queue it.
     */
    dispatchEventloopMessage(message) {
        if (this.eventloopWaiters.length > 0) {
            const waiter = this.eventloopWaiters.shift();

            clearTimeout(waiter.timeout);
            waiter.resolve(message);

            return;
        }

        this.messageQueue.push(message);
    }

    /**
     * Wait for the next unsolicited WebSocket message.
     *
     * Equivalent to the PHP eventloop() method.
     *
     * @returns {Promise<object|array|boolean|null>}
     */
    async eventloop() {
        if (this.messageQueue.length > 0) {
            return this.processEventloopMessage(this.messageQueue.shift());
        }

        if (this.closed || this.connection.readyState === WebSocket.CLOSED) {
            throw new Error('WebSocket connection closed.');
        }

        return new Promise((resolve, reject) => {
            const waiter = {
                timeout: null,
                resolve: (message) => {
                    try {
                        resolve(this.processEventloopMessage(message));
                    } catch (error) {
                        reject(error);
                    }
                },
                reject,
            };

            waiter.timeout = setTimeout(() => {
                const index = this.eventloopWaiters.indexOf(waiter);

                if (index !== -1) {
                    this.eventloopWaiters.splice(index, 1);
                }

                // No message received within 2 seconds.
                resolve(null);
            }, 2000);

            this.eventloopWaiters.push(waiter);
        });
    }

    /**
     * Process an eventloop message.
     */
    processEventloopMessage(reply) {
        if (Object.prototype.hasOwnProperty.call(reply, 'result')) {
            this.errno = 0;
            this.error = null;

            return reply.result;
        }

        if (Object.prototype.hasOwnProperty.call(reply, 'error')) {
            this.errno = reply.error.code;
            this.error = reply.error.message;

            return false;
        }

        // Non-RPC WebSocket messages are returned as-is.
        return reply;
    }

    /**
     * Encode and send a query to the RPC server.
     *
     * @param {string} method
     * @param {object|array|null} params
     * @param {boolean} no_wait
     *
     * @returns {Promise<object|array|boolean>}
     */
    async query(method, params = null, no_wait = false) {
        if (this.closed || this.connection.readyState !== WebSocket.OPEN) {
            throw new Error('WebSocket connection is not open.');
        }

        const id = generateRandomId();

        const rpc = {
            jsonrpc: '2.0',
            method: method,
            params: params,
            id: id,
        };

        const json_rpc = JSON.stringify(rpc);

        if (no_wait) {
            this.connection.send(json_rpc);
            return true;
        }

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingRequests.delete(id);

                reject(new Error('RPC request timed out.'));
            }, 10000);

            this.pendingRequests.set(id, {
                resolve,
                reject,
                timeout,
            });

            this.connection.send(json_rpc, (error) => {
                if (error) {
                    clearTimeout(timeout);
                    this.pendingRequests.delete(id);
                    reject(error);
                }
            });
        });
    }

    rpc() {
        return new Rpc(this);
    }

    whowas() {
        return new Whowas(this);
    }

    stats() {
        return new Stats(this);
    }

    user() {
        return new User(this);
    }

    channel() {
        return new Channel(this);
    }

    serverban() {
        return new ServerBan(this);
    }

    spamfilter() {
        return new Spamfilter(this);
    }

    nameban() {
        return new NameBan(this);
    }

    server() {
        return new Server(this);
    }

    serverbanexception() {
        return new ServerBanException(this);
    }

    log() {
        return new Log(this);
    }

    message() {
        return new Message(this);
    }

    securitygroup() {
        return new SecurityGroup(this);
    }

    close() {
        if (this.connection.readyState === WebSocket.OPEN ||
            this.connection.readyState === WebSocket.CONNECTING) {
            this.connection.close();
        }
    }
}

function generateRandomId() {
    return Math.floor(Math.random() * 99999) + 1;
}

module.exports = Connection;
