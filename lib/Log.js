class Log {
    constructor(connection) {
        this.connection = connection;
    }

    async subscribe(sources) {
        return this.connection.query('log.subscribe', {
            sources: sources,
        });
    }

    async unsubscribe() {
        return this.connection.query('log.unsubscribe');
    }

    async getAll(sources = null) {
        const response = await this.connection.query('log.list', { sources: sources });

        if (typeof response !== 'boolean' && response.list)
            return response.list;

        return false;
    }

    async send(msg, level = 'info', subsystem = 'custom', event_id = 'CUSTOM_EVENT') {

        // Support de send({ msg, level, subsystem, event_id })
        if (typeof msg === 'object' && msg !== null) {
            ({
                msg,
                level = 'info',
                subsystem = 'custom',
                event_id = 'CUSTOM_EVENT'
            } = msg);
        }

        return this.connection.query('log.send', {
            msg,
            level,
            subsystem,
            event_id
        });
    }


}

module.exports = Log;
