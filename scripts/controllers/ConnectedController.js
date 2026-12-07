'use strict';

/**
 * @ngdoc function
 * @name myjdWebextensionApp.controller:ConnectedCtrl
 * @description
 * # ConnectedCtrl
 * Controller of the myjdWebextensionApp
 */
angular.module('myjdWebextensionApp')
    .controller('ConnectedCtrl', ['$scope', 'ExtensionMessagingService', 'ApiErrorService', '$timeout', '$interval', 'StorageService', 'BackgroundScriptService', function ($scope, ExtensionMessagingService, ApiErrorService, $timeout, $interval, storageService, BackgroundScriptService) {
        $scope.autoGrabberState = {
            isActive: false,
            activeTabs: []
        };

        // the server list is authoritative: a device failing its direct poll
        // is removed instantly, and the next listdevices refresh re-adds it
        // as soon as the array contains it again - no artificial suppression
        $scope.$on('myjd-device-unreachable', function (event, deviceId) {
            if (!deviceId) return;
            $timeout(function () {
                var before = ($scope.devices || []).length;
                $scope.devices = ($scope.devices || []).filter(function (device) {
                    return device.id !== deviceId;
                });
                if ($scope.devices.length !== before) {
                    storageService.set(storageService.STORAGE_DEVICE_LIST_KEY, $scope.devices);
                }
            }, 0);
        });

        var onDeviceListResult = function (result) {
            $timeout(function () {
                if (result.data.error) {
                    $timeout(function () {
                        $scope.initializing = false;
                        $scope.state.error.message = ApiErrorService.createReadableApiError(ApiErrorService.createApiError(result.data.error));
                    }, 0);
                } else if (result.data.devices) {
                    $timeout(function () {
                        $scope.initializing = false;
                        if ($.isArray(result.data.devices)) {
                            $scope.devices = result.data.devices;
                            $scope.devicesMayBeStale = false;
                            storageService.set(storageService.STORAGE_DEVICE_LIST_KEY, $scope.devices);
                        }
                    }, 0);
                }
            }, 0);
        };

        /*function checkAutograbberRunning() {
            ExtensionMessagingService.sendMessage("autograbber", "is-active").then(function (result) {
                $timeout(function () {
                    $scope.autoGrabberState.isActive = result.data.active;
                });
            });
        }

        function getAutograbberTabs() {
            ExtensionMessagingService.sendMessage("autograbber", "get-active-tabs").then(function (result) {
                $timeout(function () {
                    console.log("" + Date.now() + " | " + JSON.stringify(result.data.active));
                    $scope.autoGrabberState.activeTabs = result.data.active;
                });
            });
        }

        checkAutograbberRunning();
        getAutograbberTabs();*/

        $scope.autograbberRunning = false;

        var updateDevices = function (silent) {
            if (!silent) {
                $timeout(function () {
                    $scope.initializing = true;
                }, 0);
            }
            BackgroundScriptService.getDevices().then(function (result) {
                if (result && result.data) {
                    onDeviceListResult(result);
                } else {
                    $timeout(function () {
                        $scope.initializing = false;
                        $scope.state.error.message = "Failed to get a list of your JDownloaders";
                    }, 0);
                }
            }).catch(function (e) {
                $timeout(function () {
                    $scope.initializing = false;
                    var apiError = ApiErrorService.createApiError(e && e.error ? e.error : e);
                    if (apiError && (apiError.type === 'NOT_CONNECTED' || apiError.type === 'AUTH_FAILED' || apiError.type === 'TOKEN_INVALID' || apiError.type === 'OFFLINE')) {
                        // No active session (or it just expired/was logged out) -
                        // session-change switches to login view.
                        return;
                    }
                    if ($scope.state.isLoggedIn) {
                        console.log($scope.state);
                        console.log(e);
                        $scope.state.error.message = ApiErrorService.createReadableApiError(apiError);
                    }
                }, 0);
            });
        };

        updateDevices();

        // keep the device list in sync while the popup is open - devices
        // appear and disappear without requiring a reopen
        var deviceListRefreshInterval = $interval(function () {
            updateDevices(true);
        }, 15000);
        $scope.$on('$destroy', function () {
            $interval.cancel(deviceListRefreshInterval);
        });

        var viewStates = {
            JD_LIST: "JD_LIST",
            CLIPBOARD: "CLIPBOARD",
            SETTINGS: "SETTINGS"
        };

        $scope.viewstate = viewStates.JD_LIST;
        $scope.devices = [];
        $scope.devicesMayBeStale = false;
        $scope.theme = window.myjdTheme ? window.myjdTheme.get() : 'auto';
        $scope.toggleTheme = function () {
            if (window.myjdTheme) {
                $scope.theme = window.myjdTheme.toggle();
            }
        };

        $scope.clipboardHistoryDisabled = false; // TODO: user settings
        $scope.initializing = false;
        $scope.state.error = {};
        $scope.showClipboardHistory = false;
        $scope.clipboardHistorySupported = document.queryCommandSupported('copy') && document.queryCommandSupported('paste');

        $scope.logout = function () {
            BackgroundScriptService.logout().then(function (result) {

            }, function (error) {

            });
        };

        $scope.reallyLogout = function () {
            $timeout(function () {
                $scope.reallyLogoutDialogShown = !$scope.reallyLogoutDialogShown;
            });
        };

        $scope.showClipboardHistoryPanel = function () {
            $timeout(function () {
                $scope.state.error = {};
                $scope.viewstate = viewStates.CLIPBOARD;
            });
        };

        $scope.showJDList = function () {
            $timeout(function () {
                $scope.state.error = {};
                $scope.viewstate = viewStates.JD_LIST;
            }, 0);
        };

        $scope.showSettings = function () {
            $timeout(function () {
                $scope.state.error = {};
                $scope.viewstate = viewStates.SETTINGS;
            }, 0)
        };

        /*$scope.stopAutoGrabber = function () {
            ExtensionMessagingService.sendMessage("autograbber", "stop");
            checkAutograbberRunning();
        };*/

        $scope.isShowingClipboard = function () {
            return $scope.viewstate === viewStates.CLIPBOARD;
        };

        $scope.isShowingJDList = function () {
            return $scope.viewstate === viewStates.JD_LIST;
        };

        $scope.isShowingSettings = function () {
            return $scope.viewstate === viewStates.SETTINGS;
        };

        BackgroundScriptService.onDeviceListChanged(function (request) {
            onDeviceListResult(request);
        });

        BackgroundScriptService.onApiError(function (error) {
            $timeout(function () {
                var errorType = error && error.data && error.data.error && error.data.error.type;
                if (errorType === "NOT_CONNECTED" || errorType === "AUTH_FAILED" || errorType === "TOKEN_INVALID" || errorType === "OFFLINE") {
                    // No active session (or it just became invalid, e.g. after
                    // logout) - the session-change handlers already switch to
                    // the login view, nothing useful to display.
                    $scope.initializing = false;
                    return;
                }
                if (errorType === "DEVICE_LIST_TIMEOUT") {
                    $scope.initializing = false;
                    $scope.state.error = {message: "Failed to get a list of your JDownloaders", raw: error.data.error};
                    return;
                }
                if (error && error.data && error.data.error && errorType !== "UNKNOWN") {
                    $scope.state.error = ApiErrorService.createReadableApiError(error.data.error) || {};
                } else {
                    $scope.state.error.message = "Unknown communication error. Please try again later."
                    $scope.state.error.raw = {};
                }
            }, 0);
        });

        BackgroundScriptService.onConnectionChanged(function (request) {
            $timeout(function () {
                if (request.data.error) {
                    $scope.state.error.message = ApiErrorService.createReadableApiError(request.data.error);
                } else if (request.data.isLoggedIn !== undefined) {
                    if (request.data.isLoggedIn === true) {
                        storageService.get(storageService.STORAGE_DEVICE_LIST_KEY, function (result) {
                            $timeout(function () {
                                $scope.devices = result[storageService.STORAGE_DEVICE_LIST_KEY] || [];
                                $scope.devicesMayBeStale = $scope.devices.length > 0;
                                if ($scope.devices && $scope.devices.length > 0) {
                                    $scope.initializing = false;
                                } else {
                                    $scope.initializing = true;
                                }
                                updateDevices();
                            }, 0);
                        });
                    } else {
                        $scope.state.isLoggedIn = false;
                    }
                }
            }, 0);
        });
    }
    ]);
