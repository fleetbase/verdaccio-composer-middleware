require('module-alias/register');

import { Logger, IPluginMiddleware, IBasicAuth, IStorageManager, PluginOptions, Config } from '@verdaccio/types';
import { Router, Request, Response, NextFunction, Application } from 'express';
import { ComposerMiddlewareConfig } from './types/index';
import { createFleetbaseClient, IFleetbaseClient } from './fleetbaseClient';
import S3Database, { S3Config } from '@fleetbase/verdaccio-fleetbase-s3-storage';
import axios from 'axios';

export default class ComposerMiddleware implements IPluginMiddleware<ComposerMiddlewareConfig> {
    public logger: Logger;
    private s3Storage: S3Database;
    private fleetbaseClient: IFleetbaseClient;

    public constructor(config: ComposerMiddlewareConfig, options: PluginOptions<ComposerMiddlewareConfig>) {
        this.logger = options.logger;
        this.fleetbaseClient = createFleetbaseClient(config);
        this.s3Storage = new S3Database(config, {
            ...options,
            config: { ...config } as S3Config & ComposerMiddlewareConfig,
        });
    }

    public register_middlewares(app: Application, auth: IBasicAuth<ComposerMiddlewareConfig>, storage: IStorageManager<ComposerMiddlewareConfig>): void {
        const router = Router();

        router.get('/packages.json', async (req: Request, res: Response, next: NextFunction) => {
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
                } catch (authError: unknown) {
                    if (axios.isAxiosError(authError) && authError.response && authError.response.status < 500) {
                        // The Fleetbase API rejected the token.
                        this.logger.warn({ status: authError.response.status }, 'Composer authentication rejected by Fleetbase API (status @{status})');
                        return this.unauthorized(res, 'Invalid or expired registry token.');
                    }

                    const message = authError instanceof Error ? authError.message : String(authError);
                    this.logger.error({ error: message }, 'Composer authentication failed: @{error}');
                    return res.status(500).json({ error: 'Internal Server Error', message: 'Could not reach the Fleetbase authentication service.' });
                }

                // Extract the list of unauthorized packages from the API response
                const unauthorizedPackages: string[] = Array.isArray(authResponse?.data?.unauthorizedPackages) ? authResponse.data.unauthorizedPackages : [];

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
                    }, {} as Record<string, any>);

                this.logger.info({ packages: filteredPackages }, 'Fetched authorized packages: @{packages}');
                res.json({ packages: filteredPackages });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.error({ error: message }, 'Error fetching composer.json files: @{error}');
                res.status(500).json({ error: 'Internal Server Error' });
            }
        });

        app.use('/', router);
    }

    private unauthorized(res: Response, message: string): Response {
        return res
            .status(401)
            .set('WWW-Authenticate', 'Bearer realm="Fleetbase Extensions Registry"')
            .json({ error: 'Unauthorized', message });
    }
}
