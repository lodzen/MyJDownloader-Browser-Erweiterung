"use strict"

angular.module('myjdWebextensionApp')
    .controller('DeviceCtrl', ['$scope', '$timeout', '$interval', 'StringUtilsService', 'ApiErrorService', 'ExtensionI18nService', 'BackgroundScriptService', function ($scope, $timeout, $interval, StringUtilsService, ApiErrorService, ExtensionI18nService, BackgroundScriptService) {
        var deviceCtrl = this;

        var states = {
            RUNNING: "RUNNING",
            PAUSE: "PAUSE",
            STOPPED_STATE: "STOPPED_STATE",
            STOPPING: "STOPPING",
            IDLE: "IDLE"//default
        };

        $scope.controlRequestRunning = false;

        this.rawStatus = {};

        $scope.states = states;

        function reset() {
            $scope.error = {};
            $scope.deviceStatus = {
                eta: "~",
                speed: "~",
                done: "~",
                total: "~",
                state: states.IDLE
            };
        }

        BackgroundScriptService.onDevicePoll($scope.device.id, function (data) {
            if (data && data.data && !data.error) {
                digestNow(function () {
                    $scope.deviceOffline = false;
                });
                deviceCtrl.rawStatus = data.result;
                var result = {};
                if (data.data.eta && data.data.eta > 0) {
                    result.eta = StringUtilsService.createEtaText(data.data.eta);
                } else {
                    result.eta = "~";
                }
                if (data.data.done && data.data.done > 0) {
                    result.done = StringUtilsService.bytesToSizeSanitized(data.data.done, 2);
                } else {
                    result.done = "~";
                }
                if (data.data.speed && data.data.speed > 0) {
                    result.speed = StringUtilsService.bytesToSizeSanitized(data.data.speed, 2) + "/s";
                } else {
                    result.speed = "~";
                }
                if (data.data.total && data.data.total > 0) {
                    result.total = StringUtilsService.bytesToSizeSanitized(data.data.total, 2);
                } else {
                    result.total = "~";
                }
                if (data.data.state) {
                    result.state = data.data.state;
                } else {
                    result.state = states.IDLE;
                }
                digestNow(function () {
                    $scope.deviceStatus = result;
                });
            } else if (data && data.error) {
                if (data.error.type === 'ABORTED') {
                    // superseded/cancelled request - no connectivity signal, ignore
                    return;
                }
                var networkFailure = data.error && (data.error.status === 0 || data.error.type === undefined || data.error.type === 'CONNECTION_REFUSED' || data.error.type === 'TIMEOUT' || data.error.type === 'UNKNOWN_ERROR');
                digestNow(function () {
                    $scope.deviceOffline = data.error && (data.error.type === 'OFFLINE' || networkFailure);
                });
                if (networkFailure) {
                    // a dead direct connection / unreachable device is the fastest
                    // indicator that the device is gone - show the offline state
                    // immediately instead of waiting for server-side propagation
                    digestNow(function () {
                        $scope.error = { message: ExtensionI18nService.getMessage('ui_my_device_offline') };
                    });
                    if (!$scope.deviceUnreachableNotified) {
                        $scope.deviceUnreachableNotified = true;
                        $scope.$emit('myjd-device-unreachable', $scope.device && $scope.device.id);
                    }
                } else {
                    handleApiError(data.error);
                }
            }
        });

        reset();

        BackgroundScriptService.devicePoll($scope.device).catch(function () {});
        var offlineTickCount = 0;
        var intervalPromise = $interval(function () {
            if ($scope.deviceOffline) {
                // device is offline - probe every ~10s instead of hammering every 2s
                offlineTickCount = (offlineTickCount + 1) % 5;
                if (offlineTickCount !== 0) {
                    return;
                }
            }
            BackgroundScriptService.devicePoll($scope.device).catch(function () {});
        }, 2000);

        $scope.start = function () {
            if ($scope.deviceStatus.state === $scope.states.PAUSE) {
                // resuming a paused controller is unpausing
                $scope.pause(false);
                return;
            }
            if (!$scope.controlRequestRunning) {
                $scope.controlRequestRunning = true;
                $scope.deviceStatus.state = $scope.states.RUNNING;
                BackgroundScriptService.sendApiRequest($scope.device, "/downloads/start").then(function (result) {
                    if (result.data && result.data.error) {
                        handleApiError(result.data.error);
                    } else {
                        handleApiRequestDone();
                    }
                }).catch(function (error) {
                    handleApiError(error);
                });
            }
        };

        $scope.pause = function (pause) {
            if (!$scope.controlRequestRunning) {
                $scope.controlRequestRunning = true;
                $scope.deviceStatus.state = pause ? $scope.states.PAUSE : $scope.states.RUNNING;

                BackgroundScriptService.sendApiRequest($scope.device, "/downloadcontroller/pause", pause).then(function (result) {
                    if (result.data && result.data.error) {
                        handleApiError(result.data.error);
                    } else {
                        handleApiRequestDone();
                    }
                }).catch(function (error) {
                    handleApiError(error);
                });
            }
        };

        $scope.stop = function () {
            if (!$scope.controlRequestRunning) {
                $scope.controlRequestRunning = true;
                $scope.deviceStatus.state = $scope.states.STOPPED_STATE;

                BackgroundScriptService.sendApiRequest($scope.device, "/downloadcontroller/stop").then(function (result) {
                    if (result.data && result.data.error) {
                        handleApiError(result.data.error);
                    } else {
                        handleApiRequestDone();
                    }
                }).catch(function (error) {
                    handleApiError(error);
                });
            }
        };

        $scope.getEncodedDeviceId = function (device) {
            return encodeURIComponent(device.id);
        };

        $scope.openInWebInterface = function (event) {
            if (event && event.preventDefault) {
                event.preventDefault();
            }
            if ($scope.devicesStale !== true) {
                openDeviceInWebInterface($scope.device);
                return;
            }
            if ($scope.webInterfaceOpening) {
                return;
            }
            $scope.webInterfaceOpening = true;
            var finishOpening = function () {
                $timeout(function () {
                    $scope.webInterfaceOpening = false;
                }, 0);
            };
            BackgroundScriptService.getDevices().then(function (result) {
                var devices = result && result.data && Array.isArray(result.data.devices) ? result.data.devices : [];
                openDeviceInWebInterface(findCurrentDevice(devices, $scope.device) || $scope.device);
                finishOpening();
            }, function () {
                openDeviceInWebInterface($scope.device);
                finishOpening();
            });
        };

        function findCurrentDevice(devices, device) {
            if (!device || !devices || devices.length === 0) {
                return null;
            }
            var i;
            for (i = 0; i < devices.length; i++) {
                if (devices[i].id === device.id) {
                    return devices[i];
                }
            }
            var matchingNames = [];
            for (i = 0; i < devices.length; i++) {
                var typeMatches = !device.type || !devices[i].type || devices[i].type === device.type;
                if (devices[i].name === device.name && typeMatches) {
                    matchingNames.push(devices[i]);
                }
            }
            return matchingNames.length === 1 ? matchingNames[0] : null;
        }

        function openDeviceInWebInterface(device) {
            if (!device || !device.id) {
                return;
            }
            chrome.tabs.create({
                url: "https://my.jdownloader.org/?deviceId=" + $scope.getEncodedDeviceId(device) + "#webinterface:downloads"
            });
        }

        function handleApiError(error) {
            var apiError = ApiErrorService.createApiError(error);
            var readableError = ApiErrorService.createReadableApiError(apiError);
            $scope.error = readableError;
        }

        function handleApiRequestDone() {
            digestNow(function () {
                $scope.controlRequestRunning = false;
            });
        }

        function digestNow(fnct) {
            $timeout(function () {
                fnct();
            }, 0);
        }

        $scope.$on('$destroy', function () {
            if (intervalPromise !== undefined) {
                $interval.cancel(intervalPromise);
            }
        });
    }]);
