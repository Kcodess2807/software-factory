Pod::Spec.new do |s|
  s.name = 'AgentRailVoice'
  s.version = '1.0.0'
  s.summary = 'On-device speech recognition for the AgentRail prompt composer.'
  s.license = 'Apache-2.0'
  s.author = 'AgentRail'
  s.homepage = 'https://github.com/agentrail-co/software-factory'
  s.source = { git: 'https://github.com/agentrail-co/software-factory.git' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'Speech'
  s.source_files = '*.swift'
end
