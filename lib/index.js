"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require('module-alias/register');
const express_1 = require("express");
const fleetbaseClient_1 = require("./fleetbaseClient");
const verdaccio_fleetbase_s3_storage_1 = __importDefault(require("@fleetbase/verdaccio-fleetbase-s3-storage"));
const axios_1 = __importDefault(require("axios"));
class ComposerMiddleware {
    logger;
    s3Storage;
    fleetbaseClient;
    constructor(config, options) {
        this.logger = options.logger;
        this.fleetbaseClient = (0, fleetbaseClient_1.createFleetbaseClient)(config);
        this.s3Storage = new verdaccio_fleetbase_s3_storage_1.default(config, {
            ...options,
            config: { ...config },
        });
    }
    register_middlewares(app, auth, storage) {
        const router = (0, express_1.Router)();
        router.get('/packages.json', async (req, res, next) => {
            try {
                // Extract bearer token from Authorization header. A missing or malformed header is
                // a 401, not an empty 200: an empty package list made Composer report "not found"
                // for every extension instead of prompting for credentials.
                const authHeader = req.headers.authorization;
                const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
                if (!token) {
                    return this.unauthorized(res, 'Missing bearer token. Authenticate with your Fleetbase registry token.');
                }
                // Authenticate with the API using the bearer token
                let authResponse;
                try {
                    authResponse = await this.fleetbaseClient.post('auth/composer-auth', { registryToken: token });
                }
                catch (authError) {
                    if (axios_1.default.isAxiosError(authError) && authError.response && authError.response.status < 500) {
                        // The Fleetbase API rejected the token.
                        this.logger.warn({ status: authError.response.status }, 'Composer authentication rejected by Fleetbase API (status @{status})');
                        return this.unauthorized(res, 'Invalid or expired registry token.');
                    }
                    const message = authError instanceof Error ? authError.message : String(authError);
                    this.logger.error({ error: message }, 'Composer authentication failed: @{error}');
                    return res.status(500).json({ error: 'Internal Server Error', message: 'Could not reach the Fleetbase authentication service.' });
                }
                // Extract the list of unauthorized packages from the API response
                const unauthorizedPackages = Array.isArray(authResponse?.data?.unauthorizedPackages) ? authResponse.data.unauthorizedPackages : [];
                // Fetch all packages from S3 storage
                const allPackages = await this.s3Storage.getAllComposerJson();
                // Ensure allPackages.packages is an object
                if (!allPackages || typeof allPackages.packages !== 'object') {
                    this.logger.error({ error: 'Invalid package format' }, 'Error fetching composer.json files');
                    return res.status(500).json({ error: 'Internal Server Error', message: 'Registry storage returned an invalid package index.' });
                }
                // Filter out unauthorized packages
                const filteredPackages = Object.keys(allPackages.packages)
                    .filter((pkgName) => !unauthorizedPackages.includes(pkgName))
                    .reduce((result, pkgName) => {
                    result[pkgName] = allPackages.packages[pkgName];
                    return result;
                }, {});
                this.logger.info({ packages: filteredPackages }, 'Fetched authorized packages: @{packages}');
                res.json({ packages: filteredPackages });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.error({ error: message }, 'Error fetching composer.json files: @{error}');
                res.status(500).json({ error: 'Internal Server Error' });
            }
        });
        app.use('/', router);
    }
    unauthorized(res, message) {
        return res
            .status(401)
            .set('WWW-Authenticate', 'Bearer realm="Fleetbase Extensions Registry"')
            .json({ error: 'Unauthorized', message });
    }
}
exports.default = ComposerMiddleware;
