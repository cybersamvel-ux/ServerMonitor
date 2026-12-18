Pod::Spec.new do |s|
  s.name           = 'KeyCommands'
  s.version        = '1.0.0'
  s.summary        = 'Hardware keyboard shortcuts for ServerMonitor'
  s.description    = 'UIKeyCommand on the root view controller (iPad, Mac), events to JS'
  s.license        = 'MIT'
  s.author         = 'ServerMonitor'
  s.homepage       = 'https://github.com/cybersamvel-ux/ServerMonitor'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
