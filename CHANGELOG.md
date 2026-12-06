# [2.2.0-next.13](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.12...v2.2.0-next.13) (2026-12-06)


### Bug Fixes

* **harness:** public paths take a service of an included file ([#214](https://github.com/no0dles/hammerkit/issues/214)) ([cfd4541](https://github.com/no0dles/hammerkit/commit/cfd45410f3af86087f2dc6e80d0202d4887d8d5a))

# [2.2.0-next.12](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.11...v2.2.0-next.12) (2026-12-06)


### Features

* **server:** limit an account's secrets to single entries ([#212](https://github.com/no0dles/hammerkit/issues/212)) ([6b42b9e](https://github.com/no0dles/hammerkit/commit/6b42b9eef3d426c8154a8c4dd44bde9dba22f968)), closes [#213](https://github.com/no0dles/hammerkit/issues/213)

# [2.2.0-next.11](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.10...v2.2.0-next.11) (2026-12-05)


### Features

* **server:** priority classes per entitlement and account ([#213](https://github.com/no0dles/hammerkit/issues/213)) ([6574948](https://github.com/no0dles/hammerkit/commit/657494854cf4ba62a7faef16754cbba58a859d6f))

# [2.2.0-next.10](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.9...v2.2.0-next.10) (2026-12-05)


### Bug Fixes

* **website:** fixes from the design audit (contrast, landmarks, tab control, footer, docs) ([#209](https://github.com/no0dles/hammerkit/issues/209)) ([bd5ff1a](https://github.com/no0dles/hammerkit/commit/bd5ff1ae0687efe6fb32e5bea39115cc1ff10760))

# [2.2.0-next.9](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.8...v2.2.0-next.9) (2026-12-05)


### Bug Fixes

* **server:** a sandbox may push to the branch it was created from ([#211](https://github.com/no0dles/hammerkit/issues/211)) ([b03f992](https://github.com/no0dles/hammerkit/commit/b03f9923394a591f20394323682bb02c84ee8580))

# [2.2.0-next.8](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.7...v2.2.0-next.8) (2026-12-05)


### Bug Fixes

* sandbox tests find ripgrep, uploads cut short retry once, a lost runner says why ([#208](https://github.com/no0dles/hammerkit/issues/208)) ([24ed891](https://github.com/no0dles/hammerkit/commit/24ed891cf3a115e30311d4c54c7a98dba2a60957))

# [2.2.0-next.7](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.6...v2.2.0-next.7) (2026-12-05)


### Bug Fixes

* **server:** a stopped sandbox run ends and frees its sandbox, also after a restart ([#204](https://github.com/no0dles/hammerkit/issues/204)) ([fd3f7e8](https://github.com/no0dles/hammerkit/commit/fd3f7e8aa26708d74f82aa1e95249cb459c12af9))

# [2.2.0-next.6](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.5...v2.2.0-next.6) (2026-12-05)


### Bug Fixes

* **sandbox:** patch edits check the hash of each file ([#207](https://github.com/no0dles/hammerkit/issues/207)) ([d4d04e0](https://github.com/no0dles/hammerkit/commit/d4d04e03a6b8461a42b4b8a26f8751f8922d8da2))


### Features

* **server:** an account takes runs only of commits on named branches ([#206](https://github.com/no0dles/hammerkit/issues/206)) ([68cbbca](https://github.com/no0dles/hammerkit/commit/68cbbcaf3885a9bdf438a8bbcc5c57c11ea3e44b))

# [2.2.0-next.5](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.4...v2.2.0-next.5) (2026-12-04)


### Bug Fixes

* the release tasks work in a clone, the checkout is read-only ([#202](https://github.com/no0dles/hammerkit/issues/202)) ([c46df6a](https://github.com/no0dles/hammerkit/commit/c46df6a16b7510f036ffa1c051501d74fa9830de))

# [2.2.0-next.4](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.3...v2.2.0-next.4) (2026-12-04)


### Bug Fixes

* export a container task's outputs under a bind mount to the host ([#201](https://github.com/no0dles/hammerkit/issues/201)) ([1c2f323](https://github.com/no0dles/hammerkit/commit/1c2f323ba7ac70e5700bb002409e13adadb3b1a5))

# [2.2.0-next.3](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.2...v2.2.0-next.3) (2026-12-04)


### Features

* **server:** proposals and run approvals wait until someone decides, and survive a restart ([#200](https://github.com/no0dles/hammerkit/issues/200)) ([8d5dc50](https://github.com/no0dles/hammerkit/commit/8d5dc500ab0caa991651a389340a85f81f6e7af9))

# [2.2.0-next.2](https://github.com/no0dles/hammerkit/compare/v2.2.0-next.1...v2.2.0-next.2) (2026-11-29)


### Features

* **server:** read registry caches on every run, push only from trusted runs ([#194](https://github.com/no0dles/hammerkit/issues/194)) ([b83c8e2](https://github.com/no0dles/hammerkit/commit/b83c8e2b58729fb0f5a123e6056f16267eae363e))

# [2.2.0-next.1](https://github.com/no0dles/hammerkit/compare/v2.1.0...v2.2.0-next.1) (2026-11-29)


### Bug Fixes

* a sandbox write is refused when the file changed since the agent read it ([#192](https://github.com/no0dles/hammerkit/issues/192)) ([fafe5fa](https://github.com/no0dles/hammerkit/commit/fafe5fa50ec2831f5260e2dc593832123a282f23))
* a sandbox's files pod is not reused and deleted under a request while it goes ([#190](https://github.com/no0dles/hammerkit/issues/190)) ([ee24498](https://github.com/no0dles/hammerkit/commit/ee24498681d61e2e5b753c0382f2a597df71d379)), closes [#189](https://github.com/no0dles/hammerkit/issues/189)
* don't warn that a variable the server sets for a run is set nowhere ([#170](https://github.com/no0dles/hammerkit/issues/170)) ([b3d5f1a](https://github.com/no0dles/hammerkit/commit/b3d5f1a5afa328eab7edb44a4b7ac2eb119f0d56))
* give services that differ only in what they run an id of their own ([#169](https://github.com/no0dles/hammerkit/issues/169)) ([a01ca8f](https://github.com/no0dles/hammerkit/commit/a01ca8f74f258558233217ea296aeea75248fa40))
* **harness:** a fetch or write whose answer is lost is not sent again ([#188](https://github.com/no0dles/hammerkit/issues/188)) ([d53809d](https://github.com/no0dles/hammerkit/commit/d53809dfc43087f0a49abe1c83806dfc62d275f2))
* **kubernetes:** a task's timeout doesn't count its wait for room under the quota ([#179](https://github.com/no0dles/hammerkit/issues/179)) ([303e9ad](https://github.com/no0dles/hammerkit/commit/303e9ad32672bdbae37e7b87a05af5f231c5bb0c))
* **kubernetes:** mount a dependency's file a task lists in its src from the dependency ([#168](https://github.com/no0dles/hammerkit/issues/168)) ([e9a977b](https://github.com/no0dles/hammerkit/commit/e9a977baadb4e0de1ed853787c5cc7f6a1fb0034))
* plan a mount without a target as the build file names it ([#176](https://github.com/no0dles/hammerkit/issues/176)) ([835c1f7](https://github.com/no0dles/hammerkit/commit/835c1f7082432717471263e4d93c27af7d056bb4))
* print the endpoints of a service run that moved while asleep ([#172](https://github.com/no0dles/hammerkit/issues/172)) ([1cf2f9f](https://github.com/no0dles/hammerkit/commit/1cf2f9ffb4b0bc9da05000e2cfcb1b75828a3bda))
* **remote:** say what to do when a run finds no build file, no branch, or a failed helper pod ([#178](https://github.com/no0dles/hammerkit/issues/178)) ([f4f7e87](https://github.com/no0dles/hammerkit/commit/f4f7e878f505641837843649811d1c7ecded0aef))
* **server:** hold the kept claims of a run's tasks, not the whole branch ([06167ad](https://github.com/no0dles/hammerkit/commit/06167ad235b1b77b1de3fc15ea319cad73b87600))


### Features

* a service run from a sandbox starts on a cluster and follows its edits ([#189](https://github.com/no0dles/hammerkit/issues/189)) ([df44a45](https://github.com/no0dles/hammerkit/commit/df44a457751f1b07f3faa8de145f7ddf50f816ba))
* extend for image builds and abstract bases ([#167](https://github.com/no0dles/hammerkit/issues/167)) ([0d897e5](https://github.com/no0dles/hammerkit/commit/0d897e5a5b3a4b223beddbc441aa9c5204c82e61))
* fail on an undeclared secret provider only when a task that runs reads it ([#175](https://github.com/no0dles/hammerkit/issues/175)) ([1421997](https://github.com/no0dles/hammerkit/commit/1421997775a6f74bfe20e572815d8fd5e25f00de))
* http and tcp healthchecks for services ([#166](https://github.com/no0dles/hammerkit/issues/166)) ([59b96b4](https://github.com/no0dles/hammerkit/commit/59b96b4dd5627f0114a36c1d03fdb93268916f4b))
* observe reads every sandbox; the sandbox, build file and approval pages reworked ([#174](https://github.com/no0dles/hammerkit/issues/174)) ([cb5367a](https://github.com/no0dles/hammerkit/commit/cb5367abcf8b70a21c9ba88cc0005f661a05a89b))
* page the dashboard's lists and their filters on the server ([#177](https://github.com/no0dles/hammerkit/issues/177)) ([8d46223](https://github.com/no0dles/hammerkit/commit/8d46223c4280bad771c5aa75ea97278e4a34b7c7))
* **remote:** clients reconnect after a server restart ([#182](https://github.com/no0dles/hammerkit/issues/182)) ([f1276f0](https://github.com/no0dles/hammerkit/commit/f1276f0cbb218fa95d7a475c6c5c11ebd95b2f24))
* **remote:** one-shot commands retry through a server restart ([#187](https://github.com/no0dles/hammerkit/issues/187)) ([0058139](https://github.com/no0dles/hammerkit/commit/005813987d5d4191dfc2daa6aadcaf33bf83eaf5))
* **server:** a resumed run takes over its Kubernetes Jobs and services ([#184](https://github.com/no0dles/hammerkit/issues/184)) ([a63c853](https://github.com/no0dles/hammerkit/commit/a63c85310145a55625cc7706467f590354b02a38))
* **server:** let a caller borrow quota above its share while the nodes have room ([ca17b9c](https://github.com/no0dles/hammerkit/commit/ca17b9c58a929427cbb5ce141dd4ba42ae620676))
* **server:** runs resume after a server restart ([#183](https://github.com/no0dles/hammerkit/issues/183)) ([301e065](https://github.com/no0dles/hammerkit/commit/301e0659d1907b439f198b34525859928c5f4473))
* **server:** sandbox commands run on over a server restart ([#186](https://github.com/no0dles/hammerkit/issues/186)) ([80186c9](https://github.com/no0dles/hammerkit/commit/80186c9082ae0ea62843728bf5c8ba0eabe2e3ab))


### Performance Improvements

* **sandbox:** sync a sandbox's edits straight into the service pod ([#191](https://github.com/no0dles/hammerkit/issues/191)) ([cc53fce](https://github.com/no0dles/hammerkit/commit/cc53fce120d7859b2f9d30fc1c55c1d059d6397d))

# [2.1.0](https://github.com/no0dles/hammerkit/compare/v2.0.0...v2.1.0) (2026-11-29)


### Features

* **server:** public paths of an endpoint skip the server's sign-in ([#193](https://github.com/no0dles/hammerkit/issues/193)) ([6bed57d](https://github.com/no0dles/hammerkit/commit/6bed57d40f26f8590e4fae30d06ade747ab4f076))

# [2.1.0-next.22](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.21...v2.1.0-next.22) (2026-11-29)


### Bug Fixes

* a sandbox's files pod is not reused and deleted under a request while it goes ([#190](https://github.com/no0dles/hammerkit/issues/190)) ([ee24498](https://github.com/no0dles/hammerkit/commit/ee24498681d61e2e5b753c0382f2a597df71d379)), closes [#189](https://github.com/no0dles/hammerkit/issues/189)

# [2.1.0-next.21](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.20...v2.1.0-next.21) (2026-11-29)


### Bug Fixes

* a sandbox write is refused when the file changed since the agent read it ([#192](https://github.com/no0dles/hammerkit/issues/192)) ([fafe5fa](https://github.com/no0dles/hammerkit/commit/fafe5fa50ec2831f5260e2dc593832123a282f23))

# [2.1.0-next.20](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.19...v2.1.0-next.20) (2026-11-29)


### Performance Improvements

* **sandbox:** sync a sandbox's edits straight into the service pod ([#191](https://github.com/no0dles/hammerkit/issues/191)) ([cc53fce](https://github.com/no0dles/hammerkit/commit/cc53fce120d7859b2f9d30fc1c55c1d059d6397d))

# [2.1.0-next.19](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.18...v2.1.0-next.19) (2026-11-29)


### Features

* a service run from a sandbox starts on a cluster and follows its edits ([#189](https://github.com/no0dles/hammerkit/issues/189)) ([df44a45](https://github.com/no0dles/hammerkit/commit/df44a457751f1b07f3faa8de145f7ddf50f816ba))

# [2.1.0-next.18](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.17...v2.1.0-next.18) (2026-11-28)


### Bug Fixes

* **harness:** a fetch or write whose answer is lost is not sent again ([#188](https://github.com/no0dles/hammerkit/issues/188)) ([d53809d](https://github.com/no0dles/hammerkit/commit/d53809dfc43087f0a49abe1c83806dfc62d275f2))

# [2.1.0-next.17](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.16...v2.1.0-next.17) (2026-11-28)


### Features

* **remote:** one-shot commands retry through a server restart ([#187](https://github.com/no0dles/hammerkit/issues/187)) ([0058139](https://github.com/no0dles/hammerkit/commit/005813987d5d4191dfc2daa6aadcaf33bf83eaf5))

# [2.1.0-next.16](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.15...v2.1.0-next.16) (2026-11-22)


### Features

* **server:** sandbox commands run on over a server restart ([#186](https://github.com/no0dles/hammerkit/issues/186)) ([80186c9](https://github.com/no0dles/hammerkit/commit/80186c9082ae0ea62843728bf5c8ba0eabe2e3ab))

# [2.1.0-next.15](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.14...v2.1.0-next.15) (2026-11-22)


### Features

* **server:** a resumed run takes over its Kubernetes Jobs and services ([#184](https://github.com/no0dles/hammerkit/issues/184)) ([a63c853](https://github.com/no0dles/hammerkit/commit/a63c85310145a55625cc7706467f590354b02a38))

# [2.1.0-next.14](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.13...v2.1.0-next.14) (2026-11-22)


### Features

* **server:** runs resume after a server restart ([#183](https://github.com/no0dles/hammerkit/issues/183)) ([301e065](https://github.com/no0dles/hammerkit/commit/301e0659d1907b439f198b34525859928c5f4473))

# [2.1.0-next.13](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.12...v2.1.0-next.13) (2026-11-22)


### Features

* **remote:** clients reconnect after a server restart ([#182](https://github.com/no0dles/hammerkit/issues/182)) ([f1276f0](https://github.com/no0dles/hammerkit/commit/f1276f0cbb218fa95d7a475c6c5c11ebd95b2f24))

# [2.1.0-next.12](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.11...v2.1.0-next.12) (2026-11-22)


### Bug Fixes

* **kubernetes:** a task's timeout doesn't count its wait for room under the quota ([#179](https://github.com/no0dles/hammerkit/issues/179)) ([303e9ad](https://github.com/no0dles/hammerkit/commit/303e9ad32672bdbae37e7b87a05af5f231c5bb0c))
* **remote:** say what to do when a run finds no build file, no branch, or a failed helper pod ([#178](https://github.com/no0dles/hammerkit/issues/178)) ([f4f7e87](https://github.com/no0dles/hammerkit/commit/f4f7e878f505641837843649811d1c7ecded0aef))

# [2.1.0-next.11](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.10...v2.1.0-next.11) (2026-11-17)


### Features

* page the dashboard's lists and their filters on the server ([#177](https://github.com/no0dles/hammerkit/issues/177)) ([8d46223](https://github.com/no0dles/hammerkit/commit/8d46223c4280bad771c5aa75ea97278e4a34b7c7))

# [2.1.0-next.10](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.9...v2.1.0-next.10) (2026-11-17)


### Bug Fixes

* plan a mount without a target as the build file names it ([#176](https://github.com/no0dles/hammerkit/issues/176)) ([835c1f7](https://github.com/no0dles/hammerkit/commit/835c1f7082432717471263e4d93c27af7d056bb4))

# [2.1.0-next.9](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.8...v2.1.0-next.9) (2026-11-17)


### Bug Fixes

* print the endpoints of a service run that moved while asleep ([#172](https://github.com/no0dles/hammerkit/issues/172)) ([1cf2f9f](https://github.com/no0dles/hammerkit/commit/1cf2f9ffb4b0bc9da05000e2cfcb1b75828a3bda))

# [2.1.0-next.8](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.7...v2.1.0-next.8) (2026-11-17)


### Features

* observe reads every sandbox; the sandbox, build file and approval pages reworked ([#174](https://github.com/no0dles/hammerkit/issues/174)) ([cb5367a](https://github.com/no0dles/hammerkit/commit/cb5367abcf8b70a21c9ba88cc0005f661a05a89b))

# [2.1.0-next.7](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.6...v2.1.0-next.7) (2026-11-16)


### Features

* fail on an undeclared secret provider only when a task that runs reads it ([#175](https://github.com/no0dles/hammerkit/issues/175)) ([1421997](https://github.com/no0dles/hammerkit/commit/1421997775a6f74bfe20e572815d8fd5e25f00de))

# [2.1.0-next.6](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.5...v2.1.0-next.6) (2026-11-16)


### Bug Fixes

* don't warn that a variable the server sets for a run is set nowhere ([#170](https://github.com/no0dles/hammerkit/issues/170)) ([b3d5f1a](https://github.com/no0dles/hammerkit/commit/b3d5f1a5afa328eab7edb44a4b7ac2eb119f0d56))

# [2.1.0-next.5](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.4...v2.1.0-next.5) (2026-11-15)


### Bug Fixes

* **kubernetes:** mount a dependency's file a task lists in its src from the dependency ([#168](https://github.com/no0dles/hammerkit/issues/168)) ([e9a977b](https://github.com/no0dles/hammerkit/commit/e9a977baadb4e0de1ed853787c5cc7f6a1fb0034))

# [2.1.0-next.4](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.3...v2.1.0-next.4) (2026-11-15)


### Bug Fixes

* give services that differ only in what they run an id of their own ([#169](https://github.com/no0dles/hammerkit/issues/169)) ([a01ca8f](https://github.com/no0dles/hammerkit/commit/a01ca8f74f258558233217ea296aeea75248fa40))

# [2.1.0-next.3](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.2...v2.1.0-next.3) (2026-11-15)


### Features

* extend for image builds and abstract bases ([#167](https://github.com/no0dles/hammerkit/issues/167)) ([0d897e5](https://github.com/no0dles/hammerkit/commit/0d897e5a5b3a4b223beddbc441aa9c5204c82e61))

# [2.1.0-next.2](https://github.com/no0dles/hammerkit/compare/v2.1.0-next.1...v2.1.0-next.2) (2026-11-15)


### Features

* http and tcp healthchecks for services ([#166](https://github.com/no0dles/hammerkit/issues/166)) ([59b96b4](https://github.com/no0dles/hammerkit/commit/59b96b4dd5627f0114a36c1d03fdb93268916f4b))

# [2.1.0-next.1](https://github.com/no0dles/hammerkit/compare/v2.0.0...v2.1.0-next.1) (2026-11-15)


### Bug Fixes

* **server:** hold the kept claims of a run's tasks, not the whole branch ([06167ad](https://github.com/no0dles/hammerkit/commit/06167ad235b1b77b1de3fc15ea319cad73b87600))


### Features

* **server:** let a caller borrow quota above its share while the nodes have room ([ca17b9c](https://github.com/no0dles/hammerkit/commit/ca17b9c58a929427cbb5ce141dd4ba42ae620676))

# [2.0.0](https://github.com/no0dles/hammerkit/compare/v1.26.0...v2.0.0) (2026-11-15)


* feat!: continuous is for services only ([9589078](https://github.com/no0dles/hammerkit/commit/958907821233ad7b59a3c0c4312b4af4411efb7b))
* feat!: remote compute release (agent harness, sandboxes, hash-only build files) ([#106](https://github.com/no0dles/hammerkit/issues/106)) ([591d76e](https://github.com/no0dles/hammerkit/commit/591d76ebfa10f6348e37c4f52e409cfe11d5f0a7))
* Merge [#135](https://github.com/no0dles/hammerkit/issues/135): service runs keep their volumes, move to new commits and hot reload; continuous is for services only ([b39943a](https://github.com/no0dles/hammerkit/commit/b39943ade8d2024e23403caf9276d40d646d2268))


### Bug Fixes

* a move of a service run goes back as it was when it fails ([73ba259](https://github.com/no0dles/hammerkit/commit/73ba259bfa38c1d20d4bb0ab4cf88e40c614a197))
* a moved service run keeps the services that did not change, with patch on Deployments only ([fd52435](https://github.com/no0dles/hammerkit/commit/fd524357486605c37ec3edb607dca552ee2a43b2))
* a rebuilt dependency of a moving service run writes beside the old build ([f629837](https://github.com/no0dles/hammerkit/commit/f6298376d1086ce57dd8dad42e0823e591ddf6c9))
* a service of a service run without a claim of its own prepares no folder of its state ([64b9121](https://github.com/no0dles/hammerkit/commit/64b9121469714d17416dac46f0b2a7d26219306e))
* a service run stopped by the server shutting down fails, with why ([294e59b](https://github.com/no0dles/hammerkit/commit/294e59bad8c6d0c38bd651239b0a98656562383e))
* a service run that is stopped ends, also when its sleepTtl passes while its services stop ([39627e9](https://github.com/no0dles/hammerkit/commit/39627e9a26ec456ed0873472758bfbfd2ceba038))
* a service that watches its files keeps its pod across the checkouts of a move, while it runs on ([95403ea](https://github.com/no0dles/hammerkit/commit/95403eaab513ee9c2dbbeb7876762d47d90c7c51))
* a service with more than one port starts on Kubernetes ([b2277a1](https://github.com/no0dles/hammerkit/commit/b2277a16a833f5f3e074b2172e5f5d96bb2d4597))
* a task of a service run archives the outputs of the state it ran at ([d0df3ea](https://github.com/no0dles/hammerkit/commit/d0df3ea18dc91724baed9b06e7392ec48aa1f8dd))
* a task that extends a container task may set mounts without an image ([b8f596d](https://github.com/no0dles/hammerkit/commit/b8f596dd1903dad12d45dee4e5211b2ee11433fa))
* a wake of a service run checks its owner's rights; review round 2 ([9ad7843](https://github.com/no0dles/hammerkit/commit/9ad78439c783ce8930cefcfe95a62db263067156))
* address review of the agent clients ([9d93a33](https://github.com/no0dles/hammerkit/commit/9d93a332fd3636b95e768c2c9b7ed3ed64c41309))
* address review of the run disclosure fixes ([f45284c](https://github.com/no0dles/hammerkit/commit/f45284c38b5946d2b6f4ff034eddf8828a89b67b))
* agent clients take parallel calls in turns and never fall back to local tools ([d0e4a5b](https://github.com/no0dles/hammerkit/commit/d0e4a5bfb3467939ca136faca808a7f616090647))
* an aggregate task runs on a no-op runtime ([19d0e0b](https://github.com/no0dles/hammerkit/commit/19d0e0b7bece756a61e0cb30979a5a2fd84e66e1))
* **cache:** never take a key from a computation that has not finished ([440e558](https://github.com/no0dles/hammerkit/commit/440e558a33f57b62a68ab3235fbc226f901fc278))
* check the git includes of fetched files on a server too ([33059c8](https://github.com/no0dles/hammerkit/commit/33059c84f2942afd4513800ba63869894eb7c661)), closes [#129](https://github.com/no0dles/hammerkit/issues/129)
* check the runner's mounts before each command ([4163726](https://github.com/no0dles/hammerkit/commit/416372663cec0533ffe04f69fe2d164e48c65eb4))
* clean up the sandbox runner with a busybox commands can not replace ([95a3cb1](https://github.com/no0dles/hammerkit/commit/95a3cb158f035f85afa0fc4a5c606767ed8382fe))
* clearer errors and local-run fixes from iwentsourcing next.17 ([4e17c7b](https://github.com/no0dles/hammerkit/commit/4e17c7ba9c7a098635c44ba8dcd5255066291622))
* **cli:** show why github-app-token failed, print the bare version, and the day of the month in logs ([280911f](https://github.com/no0dles/hammerkit/commit/280911f097997da57e6045a1c3b9cc3560150a5a))
* compare what a container of a server run binds with the run's files ([#161](https://github.com/no0dles/hammerkit/issues/161)) ([6fad848](https://github.com/no0dles/hammerkit/commit/6fad848e99b5885809c8cf6348bdd6ba41a74875))
* compare Windows file ids of a provider command as bigints ([306ba49](https://github.com/no0dles/hammerkit/commit/306ba499863060c5bd23ef41c43546f8d8a53d73)), closes [#129](https://github.com/no0dles/hammerkit/issues/129)
* cover the gzip archive in the empty linked file specs ([0ecd29f](https://github.com/no0dles/hammerkit/commit/0ecd29f6df85f6f1a0a03d8b624ef48b6bd10551))
* cover the gzip archive in the empty linked file specs ([6e8086f](https://github.com/no0dles/hammerkit/commit/6e8086fdba350aefb59d2b72bca92d3b623f67f4))
* **dashboard:** drop the observes label next to the signed-in name ([7346eef](https://github.com/no0dles/hammerkit/commit/7346eefd5fb93e188fa4a8649ef7fd0752aae9b9))
* **dashboard:** the whole log of a run from its card, also before any task ran ([954f18c](https://github.com/no0dles/hammerkit/commit/954f18caac2fa20bf76c39df569113390ae3a8b8))
* **dashboard:** the whole log of a run from its page, and a task log that stays where it was read ([99f827a](https://github.com/no0dles/hammerkit/commit/99f827a0a88e816ed8a474533b314dfb8a4f210d))
* delete the network policies of an item by name ([3605726](https://github.com/no0dles/hammerkit/commit/360572633087065cfacde50b0c3a22e911818ab9))
* end at services that need each other, and keep a service's reset task out of provability ([2034a33](https://github.com/no0dles/hammerkit/commit/2034a33de5c24698569ca6e98d0c3d41d127eef9))
* end the check key at services that need each other, also past an await ([e0e7c87](https://github.com/no0dles/hammerkit/commit/e0e7c875cf65438f36d8cc42d76f81da209e2caf))
* give a task whose outputs shared one cache archive a new id too ([aee0d10](https://github.com/no0dles/hammerkit/commit/aee0d1073c664ae833e65b392863680778451de7)), closes [#112](https://github.com/no0dles/hammerkit/issues/112)
* give each output of a task its own folder in its Kubernetes claim ([969d2b1](https://github.com/no0dles/hammerkit/commit/969d2b16b193aa6dc8274e5c7818f710feea6a79))
* hand local commands the PATH of the process on Windows ([126d79c](https://github.com/no0dles/hammerkit/commit/126d79c1b21fa28a27c96c19b7d9f611997902cd))
* harden verified checks after review ([c5b0b7f](https://github.com/no0dles/hammerkit/commit/c5b0b7fab03ec1d813989ff3a82fe172a82b9d22))
* **harness:** say why the server could not be reached ([15d1d02](https://github.com/no0dles/hammerkit/commit/15d1d022b371f82c4b1e085eeebcb44811cb749d))
* keep `hammerkit server` running on SIGHUP, which reloads its entitlements ([80c0c5b](https://github.com/no0dles/hammerkit/commit/80c0c5b3083f0d8a49b0eb7a6383b0b2a614956c))
* keep a forward a ceiling allows through a pattern off private addresses ([4c78046](https://github.com/no0dles/hammerkit/commit/4c78046b3aadc08c04acd0c687ecbf29f088dc47))
* keep a SIGHUP while the server starts and give it back on every exit ([73556d5](https://github.com/no0dles/hammerkit/commit/73556d563d293c10d7faac861d7321ac69dff634))
* keep need names out of the proxy's patterns and gate limited pods ([daa7aec](https://github.com/no0dles/hammerkit/commit/daa7aecb40144996eed3b4876e40a8dd5b94716c))
* keep node-tar from ending an archive twice on an empty linked file ([1a062d6](https://github.com/no0dles/hammerkit/commit/1a062d660caa2b28e696fd47b067d6650fed5e5e)), closes [#117](https://github.com/no0dles/hammerkit/issues/117)
* keep node-tar from ending an archive twice on an empty linked file ([6c8f8df](https://github.com/no0dles/hammerkit/commit/6c8f8df363b9334a4464a131befe732782936d2c)), closes [#117](https://github.com/no0dles/hammerkit/issues/117)
* keep one runner for the runs of a sandbox ([5ea7737](https://github.com/no0dles/hammerkit/commit/5ea7737630e4c856e35c51db928b0d5aa093a406))
* keep starting the runner when its command stops meanwhile ([586a097](https://github.com/no0dles/hammerkit/commit/586a097136bf7c132cf3bb0fab4a43eecb0fe79a))
* keep state keys short enough for a Kubernetes label ([6b6f67b](https://github.com/no0dles/hammerkit/commit/6b6f67bf90312250bda9af82042b4d127b609ed1)), closes [#119](https://github.com/no0dles/hammerkit/issues/119) [#121](https://github.com/no0dles/hammerkit/issues/121)
* keep the proxy token out of secret references and pin it to the init containers ([3f4c0e8](https://github.com/no0dles/hammerkit/commit/3f4c0e811e670d0ace0aab1d5c792d781c17bbd2))
* key a task's cache by the services it needs, and hash with sha256 ([31990c3](https://github.com/no0dles/hammerkit/commit/31990c39d0908ed3e253c15ff748e4b6361a12b5))
* **kubernetes:** a path mounted inside a read-only src folder gets its place first ([0963a49](https://github.com/no0dles/hammerkit/commit/0963a49ae84e325c361be7809e7ff8a50467ce5b)), closes [#144](https://github.com/no0dles/hammerkit/issues/144)
* **kubernetes:** a service without a healthcheck counts as up once it ran 10s ([31010af](https://github.com/no0dles/hammerkit/commit/31010afc412e0e987d1c0ea7f04ac81c95b2359f))
* **kubernetes:** a startup probe gives a service its healthcheck timeout to start ([cc7ec04](https://github.com/no0dles/hammerkit/commit/cc7ec04f3946e9433908ba53229996e7fec1de65)), closes [#137](https://github.com/no0dles/hammerkit/issues/137)
* **kubernetes:** a task's output as it prints it, not once its job ended ([a93ca96](https://github.com/no0dles/hammerkit/commit/a93ca9661d61b6e90030b0bd7ada6181cfdfd539))
* **kubernetes:** a task's pod refused by the quota says so and fails in time ([48c78aa](https://github.com/no0dles/hammerkit/commit/48c78aa8c80411f186c576b1b9429b7ceb111dfe))
* **kubernetes:** an ended container starts again only in a pod that restarts it ([432119e](https://github.com/no0dles/hammerkit/commit/432119ec04e87cc415ab3eec563bbd275d6b0331)), closes [#137](https://github.com/no0dles/hammerkit/issues/137)
* **kubernetes:** an output that is a file is written, stored and restored as a file ([50c1f4c](https://github.com/no0dles/hammerkit/commit/50c1f4c18139334432d2c9200da01b9696f78da6))
* **kubernetes:** fail a crash-looping service also while its crash shows as ended ([9c45677](https://github.com/no0dles/hammerkit/commit/9c4567727cd91d1468bce472ca3b441eb53096e1))
* **kubernetes:** fail a quota wait only when services alone hold the room ([b8dd78b](https://github.com/no0dles/hammerkit/commit/b8dd78b2d5b5b7f7147faef8f659304b6c2d642e))
* **kubernetes:** give a task the sources of its dependencies ([ae71c74](https://github.com/no0dles/hammerkit/commit/ae71c742710d96739b59d7132d524c4522bdc1d5))
* **kubernetes:** hold a limited pod back until its network policy holds ([5cc4348](https://github.com/no0dles/hammerkit/commit/5cc43488a22775593d4eafc773fbc5dac9bc7d03)), closes [#98](https://github.com/no0dles/hammerkit/issues/98)
* **kubernetes:** isolate the namespaces of callers and narrow the server's rights ([ddfb8cf](https://github.com/no0dles/hammerkit/commit/ddfb8cfbc11630b340ed706f6d9e6ecbb1759a77))
* **kubernetes:** keep the claims of an approved sandbox run apart ([e5dde97](https://github.com/no0dles/hammerkit/commit/e5dde9796faad1dfc1926c6a02b63ee76f702812))
* **kubernetes:** keep the claims of approved runs per sandbox ([52cd7b7](https://github.com/no0dles/hammerkit/commit/52cd7b7428cd806faf7b0ac8c20370775e687447))
* **kubernetes:** keep the sources of dependencies apart in a task's claim ([8549904](https://github.com/no0dles/hammerkit/commit/8549904d5e708d8614ea4337c16a253d716e22cd))
* **kubernetes:** label runs with a value every run id can have ([b86327d](https://github.com/no0dles/hammerkit/commit/b86327d6d0e13ad1c25c4dd1047d8f1d673fefdb))
* **kubernetes:** mount a src inside a folder of another src with that folder ([416ca4d](https://github.com/no0dles/hammerkit/commit/416ca4d0fded05e8efa79f4b8aafd2dbbab99b00))
* **kubernetes:** read a task's log on from where it got to when following breaks off ([ba7b5bb](https://github.com/no0dles/hammerkit/commit/ba7b5bb9b9a87db904439a4e184e45e35ccc11fe))
* **kubernetes:** restore cached outputs into a claim made for the run ([f362b71](https://github.com/no0dles/hammerkit/commit/f362b71795ddf1edd10b68a125be2401b73af5e3))
* **kubernetes:** size the transfer pods of a claim for a full quota ([9a6c218](https://github.com/no0dles/hammerkit/commit/9a6c21871d011114d11df1ccd0db9837e94fd112))
* **kubernetes:** stop waiting for room under the quota once the run is stopped ([b8d67c4](https://github.com/no0dles/hammerkit/commit/b8d67c408bf332495d970b0fbcea3bef94376359))
* **kubernetes:** test the disk check of src mounts, and find nested places on Windows ([02a85e5](https://github.com/no0dles/hammerkit/commit/02a85e5b3b4f8294d067f76a01e25c70a972f6b8))
* **kubernetes:** the healthcheck deadline bounds each start of a service's container ([f075fad](https://github.com/no0dles/hammerkit/commit/f075fadc622a8e5e19a6bf1d8816da62fc245157)), closes [#137](https://github.com/no0dles/hammerkit/issues/137)
* **kubernetes:** the startup probe outlasts the wait's healthcheck timeout ([6fbdb4e](https://github.com/no0dles/hammerkit/commit/6fbdb4e49eb5ca2a7ac568d46fd9071b61b4c2d1)), closes [#137](https://github.com/no0dles/hammerkit/issues/137)
* **kubernetes:** the store pod of a task lists only the claims it mounts ([9095e02](https://github.com/no0dles/hammerkit/commit/9095e02486e8bd5d50d401d3f6219561cbca9b71))
* **kubernetes:** the store pod of a task mounts only its outputs ([255d2c4](https://github.com/no0dles/hammerkit/commit/255d2c43db0083f8e2058c8824ff611aca38fd3d))
* leave out unpublished files in a server's checks, host config secrets win ([646108f](https://github.com/no0dles/hammerkit/commit/646108faaca5128a835634830790e97ec6ab47d2))
* leave the sandbox's files alone when they are below /tmp in the runner ([fb3716e](https://github.com/no0dles/hammerkit/commit/fb3716ee0473843d00f6fe734b3f81387b0e47fb))
* let down stop a service on a kubernetes environment ([58f860d](https://github.com/no0dles/hammerkit/commit/58f860d77dffde5bc80b943d10f0cd46a4c3f80e))
* let the egress proxy try every checked address of a host ([60cc671](https://github.com/no0dles/hammerkit/commit/60cc671a8b870e9db72c0e431b79eabfb102d641))
* let the egress proxy try every checked address of a host ([64fd7e8](https://github.com/no0dles/hammerkit/commit/64fd7e81be3fea4e32f459626c635638a66bc67c))
* log refused endpoint upgrades; test a browser's WebSocket with the sign-in cookie ([1d4a050](https://github.com/no0dles/hammerkit/commit/1d4a050004fbd86e118d7ab2c9e42c846446caac))
* make network limits hold on Docker and Kubernetes ([26013b0](https://github.com/no0dles/hammerkit/commit/26013b0783046e50bf4770aad12f04de795c182e))
* name 2.0.0 instead of 1.27.0 in the guides and the server-version error ([86034cd](https://github.com/no0dles/hammerkit/commit/86034cdf2b73bb7b844c828c0e6243c6b216d7a0)), closes [#135](https://github.com/no0dles/hammerkit/issues/135) [#106](https://github.com/no0dles/hammerkit/issues/106)
* name a namespace without a Pod Security label as such in the capabilities error ([94fe3d5](https://github.com/no0dles/hammerkit/commit/94fe3d5bca9da35cf87461ae905af160f91d8089))
* name claim folders by the path in the project, whatever the run's directory or order ([f0727f5](https://github.com/no0dles/hammerkit/commit/f0727f517c3cf3f8f4279404799af7494b10116d))
* name sandbox commits by their email and keep k8s setup out of task output ([#115](https://github.com/no0dles/hammerkit/issues/115)) ([f0f81fc](https://github.com/no0dles/hammerkit/commit/f0f81fc46e8ab6fc2e374a62fac2f5abf34d480c))
* **network:** keep helper containers and sidecars off the task's network ([#159](https://github.com/no0dles/hammerkit/issues/159)) ([92c89b8](https://github.com/no0dles/hammerkit/commit/92c89b83af2cb7cb4c9b85fb0f712fd7cbcc53f5))
* no namespace patch for capabilities, full baseline parity in the admission policy ([cd881a3](https://github.com/no0dles/hammerkit/commit/cd881a3f0c2033d1ec0044493e142e7ba4bfb5f5))
* no-restore review round 1 ([88bd08b](https://github.com/no0dles/hammerkit/commit/88bd08ba87fcb4153caf5112933a79848ca429d0))
* note that Windows archives can grow, and place the link cache comment ([2e504ca](https://github.com/no0dles/hammerkit/commit/2e504ca73b81cd58ace5857cb0416faf7bda9b32)), closes [#117](https://github.com/no0dles/hammerkit/issues/117)
* pack a hard link as a link only when its file id is exact ([fdcb03d](https://github.com/no0dles/hammerkit/commit/fdcb03d8ee87de3cdd46d948adc7c319d719e8bf))
* pack archives one file at a time to avoid node-tar's hard link hang ([52902b5](https://github.com/no0dles/hammerkit/commit/52902b5115defd1c282256178b838505399373b0))
* pack every archive through packArchive and test that links survive ([3c78ee1](https://github.com/no0dles/hammerkit/commit/3c78ee1d1e80aa7c68c07735b377a0cfb4c7f61f))
* reach a Kubernetes service without ports and report why a task failed there ([82e78ad](https://github.com/no0dles/hammerkit/commit/82e78adf6c951869f2003b98c8b73f7c6925aee9))
* read secrets in a Kubernetes Job again from the compiled CLI ([112bcee](https://github.com/no0dles/hammerkit/commit/112bcee2e44a123a7b7d29a35d8cb791a539a5ac))
* read the clock once when a service run comes up ([5d17b81](https://github.com/no0dles/hammerkit/commit/5d17b81478d1dfed4133d7579aacc97925a23b14))
* read the pod's own security context in place in the admission policy ([7701fb0](https://github.com/no0dles/hammerkit/commit/7701fb043f42dd55b2b20ad4defb99106449ca90))
* refuse arguments for tasks holding server credentials, show approvers everything ([9fa272e](https://github.com/no0dles/hammerkit/commit/9fa272e7a84c99227405d537151c0945d36c833e))
* refuse arguments when any item of the run reads a secret ([56aac39](https://github.com/no0dles/hammerkit/commit/56aac39ebdeddcc16194815d8707e804b37cef48))
* **remote:** ask git where the build file is in its repository ([79ce955](https://github.com/no0dles/hammerkit/commit/79ce95551e5617318b473597aec51bef1506aac7))
* **remote:** decide on the dashboard only with a recent sign-in ([d956033](https://github.com/no0dles/hammerkit/commit/d956033a675e5b7a66f3f595950e16ceacd44e4f))
* **remote:** keep token commands where hammerkit 1.26 can read them ([e7eccf2](https://github.com/no0dles/hammerkit/commit/e7eccf2553135c7a4f6c5f22a747f0a531da11bd))
* **remote:** mark versions published from changed files, show published versions ([531e589](https://github.com/no0dles/hammerkit/commit/531e5895b7c7d4a20e59d1e92f4df0eda67ebebf))
* **remote:** one run, not 1 runs, in remote tasks ([e2afbb1](https://github.com/no0dles/hammerkit/commit/e2afbb180d76e59d5caa3cb284a9332783108170))
* **remote:** remote run waits for the cancel to reach the server, CI guide hardening from review ([7796118](https://github.com/no0dles/hammerkit/commit/779611862e149e26a57d0e9463c2462be57e349e))
* **remote:** review round 1 of the traceable failures ([476d9d8](https://github.com/no0dles/hammerkit/commit/476d9d89857c697989d6dfa466d4f9f7c233ba84))
* **remote:** say "already proposed" for a waiting proposal and fix review findings ([9b522f9](https://github.com/no0dles/hammerkit/commit/9b522f940757037ddd6061012eaa8c06d39390ae))
* **remote:** show a decided proposal instead of failing on its dropped files ([f1ea366](https://github.com/no0dles/hammerkit/commit/f1ea366fb82ae77414aba7bee242cf4272878819))
* **remote:** the run page asks the whole run only where it may read it, and lint the rules of hooks ([e4b7712](https://github.com/no0dles/hammerkit/commit/e4b77120eeaaba6f13a13b6d144f1041ddd15162))
* retry review round 1 (recent sign-in, live service run, sandbox hint) ([307eaa9](https://github.com/no0dles/hammerkit/commit/307eaa99cd94e0884b9af7dfcbb046b4c97fdcc4))
* reuse the outputs a service run's claim holds on wake and move ([e3c436f](https://github.com/no0dles/hammerkit/commit/e3c436fc7f364f0f7b8c92e612c4f2122610c3bb))
* review follow-ups for the local defaults ([71a89d8](https://github.com/no0dles/hammerkit/commit/71a89d8f7ce2286adcaee50124541553e4407838))
* review of the task tools: their turn tested, shell guardrail documented ([9670445](https://github.com/no0dles/hammerkit/commit/967044599ea93338c2d0732f59107296b1efa2b3))
* review round 1 of the include fixes ([e709f3c](https://github.com/no0dles/hammerkit/commit/e709f3cab4fe8dd7baedc7333a4cd0db6035f0fa))
* review round 1 of the longest-chain scheduling ([8f845c9](https://github.com/no0dles/hammerkit/commit/8f845c9cd2590c96806bb86b6ddd36dd0f38d83c))
* review round 1 of the next.17 fixes ([9d8a066](https://github.com/no0dles/hammerkit/commit/9d8a066fa55787ab9f3b8d390ffb884cae05d53f))
* review round 1 of up/down by name and include inputs ([d8a7316](https://github.com/no0dles/hammerkit/commit/d8a7316f3e53b1fdf282b1a0150b91e9118f0d7d))
* say why an allowed host's https URL fails through the egress proxy ([de550b4](https://github.com/no0dles/hammerkit/commit/de550b4d8c407048f1994f745f066c847982d2b5))
* **secrets:** run the release binary as its own secret provider ([ea40131](https://github.com/no0dles/hammerkit/commit/ea40131449170a918bc0b1ba74c18a740f78487b))
* **server:** a new commit of a run that is up is not one more asleep ([deb37a0](https://github.com/no0dles/hammerkit/commit/deb37a0fe4f96ec1dc4d57cc510bd9aeb7d780ff))
* **server:** back up a failed taskkill and report a leftover run directory to the operator ([2a4bf5a](https://github.com/no0dles/hammerkit/commit/2a4bf5afcb462e837b63f48295fa344b3a4905c2))
* **server:** bind the sign-in of an endpoint to its browser, cap the return path ([bd39b56](https://github.com/no0dles/hammerkit/commit/bd39b566957f344d94bbc9c5edb2eab9488f88a6))
* **server:** bound the claims of tasks, and free the kept ones a run does not use ([a91aa77](https://github.com/no0dles/hammerkit/commit/a91aa77bc9f0f29f96e27580917364ba7eacceb2))
* **server:** bound the work of an edit batch and of one parse ([087ebff](https://github.com/no0dles/hammerkit/commit/087ebff176dfb0aae3ab40be1ede2ad9a5cd569e))
* **server:** bound what one request can make the server hold or compute ([975d4a9](https://github.com/no0dles/hammerkit/commit/975d4a9f00374c84e91eea8932aa07228dd28400))
* **server:** cancel a run on its standard input instead of with taskkill ([c2def11](https://github.com/no0dles/hammerkit/commit/c2def110e7ad8326529ff1d91c53306245fbc7e1))
* **server:** cap the service runs one caller keeps asleep ([a2dd46f](https://github.com/no0dles/hammerkit/commit/a2dd46f0f75b91116d67baeb14b4eecd36b9c3f1))
* **server:** close the sandbox findings of the harness review ([4aad249](https://github.com/no0dles/hammerkit/commit/4aad2490011e4ca241728436bb620bc910a1344f))
* **server:** close waits until the records of evicted runs are removed ([ae7726a](https://github.com/no0dles/hammerkit/commit/ae7726af0bc49ec093045244ae3e0e90240856a3))
* **server:** combine the network ceilings of a sandbox run in its process ([0c6798a](https://github.com/no0dles/hammerkit/commit/0c6798a5c7f4574d84beba12edee72db61f9f6f5))
* **server:** count same-second edits of a sandbox as changes ([74a8ab9](https://github.com/no0dles/hammerkit/commit/74a8ab917a9d40c2a0e6f25472ec7d9f95f0c29c))
* **server:** date the copied index like the original, as the harness clients do ([7b40148](https://github.com/no0dles/hammerkit/commit/7b40148c1327f2114b517805172cda8a9e2f1261))
* **server:** harden the sign-in of service run endpoints ([eb05426](https://github.com/no0dles/hammerkit/commit/eb05426dee4e3a6942c8bb67c7a47ec696fcf5eb))
* **server:** index run logs once, keep task outcomes across scopes ([5c3bafd](https://github.com/no0dles/hammerkit/commit/5c3bafd662d1e13c76e0d47df601ef98f144b7de))
* **server:** keep a cancelled run's outcome when Windows holds its directory ([f9b4ca5](https://github.com/no0dles/hammerkit/commit/f9b4ca5e9a6f478529a07dd94060a799bd758ed4)), closes [#84](https://github.com/no0dles/hammerkit/issues/84)
* **server:** keep a cancelled run's outcome when Windows holds its directory ([9a74fcf](https://github.com/no0dles/hammerkit/commit/9a74fcfb16793685a34ae57486e7a1c8588cdfcd))
* **server:** keep a Kubernetes sandbox's git data out of what tasks mount, and push from it ([a23bae3](https://github.com/no0dles/hammerkit/commit/a23bae319abf7141444858b87f9cb7c14e518b6d))
* **server:** keep a sandbox's files as committed whatever the machine's line endings ([f02dfc5](https://github.com/no0dles/hammerkit/commit/f02dfc5733f16fdbb5d2b326ef993e838f339cad))
* **server:** keep a service's inherited outputs under their names on a scoped run ([b6a6f38](https://github.com/no0dles/hammerkit/commit/b6a6f3819f86609d9a4029d55677c89d786c8337))
* **server:** keep runs from a commit hash on the repository's claims, and say how branches share disk ([d07ffeb](https://github.com/no0dles/hammerkit/commit/d07ffeb391c47831caaeefc68e8ca3988bfb3a2f))
* **server:** keep runs of different callers apart on a shared server ([681b56e](https://github.com/no0dles/hammerkit/commit/681b56e1f9cd7c880a9116197f9889ce1ef7f25a))
* **server:** label the pod of a sandbox's files as limited, so no default policy of its namespace selects it ([c34a1e3](https://github.com/no0dles/hammerkit/commit/c34a1e386a74653bf42843f04f2f1b644d44a98e))
* **server:** leave hammerkit's run state out of a sandbox's changes ([0e13332](https://github.com/no0dles/hammerkit/commit/0e13332f2b93baf1a98751a5a2030562cec78e1d))
* **server:** let nothing into an egress proxy that its own policy does not let in ([e66cd73](https://github.com/no0dles/hammerkit/commit/e66cd7370e8ce0ce74ce00060b34e9a3868e9d10))
* **server:** name the empty global git config so git for Windows opens it ([c34efc9](https://github.com/no0dles/hammerkit/commit/c34efc9ab1d6dc1f31c7e4f2d518873882ad6819))
* **server:** name what a task generates where it is in the bundle ([c7b0c1c](https://github.com/no0dles/hammerkit/commit/c7b0c1caa7c7b8663b68ee666d89b498ea746a46))
* **server:** need networkPolicy enforced for limited sandbox runs on Kubernetes ([99f0e5a](https://github.com/no0dles/hammerkit/commit/99f0e5a95423a97cd6b6963d65eb1c0d478a275d))
* **server:** old service runs no longer block the up limits ([831d83c](https://github.com/no0dles/hammerkit/commit/831d83c7fe8fdf5f11ad2c76c2016d99d3840898))
* **server:** only the newest service run of a name stays up ([43ba74c](https://github.com/no0dles/hammerkit/commit/43ba74c9d30c068c655a014e6b18842f976e2531))
* **server:** plan every task of a run up front and keep approved runs' cache apart ([966dc19](https://github.com/no0dles/hammerkit/commit/966dc1909f2c66fa2907eed4aaf8e3f51f2d3a92))
* **server:** point the sandbox read at a missing git config, as the file API does ([ce66ea5](https://github.com/no0dles/hammerkit/commit/ce66ea57f6540245c5c375eb87cc821e10e758c7))
* **server:** push only with the source's own credential ([e48c369](https://github.com/no0dles/hammerkit/commit/e48c3696fbc227a09a410605b21ed408be00bf25))
* **server:** read a sandbox's files with an empty git config on Windows too ([8b9a58a](https://github.com/no0dles/hammerkit/commit/8b9a58a70d3b44bb7902f107a3cd3df46c0cd2c8))
* **server:** read sandboxes without a global git config on Windows too ([b1c3dd5](https://github.com/no0dles/hammerkit/commit/b1c3dd5669cb75f4e2fa0e7747d7691d1945e0c6))
* **server:** receive a file sent twice at once only once ([fbf2461](https://github.com/no0dles/hammerkit/commit/fbf2461c7ca8a3995d0300f1aa50f27364071c90))
* **server:** refuse a kubernetes sandbox commit with hammerkit's run state ([cfeb761](https://github.com/no0dles/hammerkit/commit/cfeb7616929ac4f3c6b324f70c8ee57bd52e0455))
* **server:** refuse paths of a run outside its source or through a link ([638d0e2](https://github.com/no0dles/hammerkit/commit/638d0e2ee199560b95c4fe8681ed2f1607629af0))
* **server:** refuse pipes, alternate credential names and nested repos in sandbox files ([6d8d1f5](https://github.com/no0dles/hammerkit/commit/6d8d1f5b9e65db230c53acfc5c4cf31b2c40b54e))
* **server:** remove the egress proxies of a sandbox that no files pod owns ([0e570db](https://github.com/no0dles/hammerkit/commit/0e570db1a52cdf79163aea10ff5d3ac9c52b0806))
* **server:** runs read their build files only from the published version ([4efa47b](https://github.com/no0dles/hammerkit/commit/4efa47b4057ad7250fa5756aa255b7cd44dfa5c9))
* **server:** sandbox review fixes, work in progress ([fcbb543](https://github.com/no0dles/hammerkit/commit/fcbb543bccc78e1b75f6ef3ae4dde55c161b9185))
* **server:** say why the remote refused a sandbox push ([663fd5f](https://github.com/no0dles/hammerkit/commit/663fd5fd28d75b98ebbf7300bb62a0056f27367d))
* **server:** send only page loads of an endpoint to the sign-in ([16dd594](https://github.com/no0dles/hammerkit/commit/16dd594aa3619a412590d374ee53f23a4654e466)), closes [#140](https://github.com/no0dles/hammerkit/issues/140)
* **server:** service runs that sleep give their place back ([9e377b5](https://github.com/no0dles/hammerkit/commit/9e377b5667780f40ce6ef30db03f65c3e299def0))
* **server:** slash paths from ripgrep's JSON on Windows ([bc81400](https://github.com/no0dles/hammerkit/commit/bc814001cf0d684ae33183dc60c18c0573ddb9b5))
* **server:** sweep only this server's caller namespaces, and review fixes to the agent guides ([13eb9d5](https://github.com/no0dles/hammerkit/commit/13eb9d51309f4a56d26c7f1064f3d2ab4b37b630))
* **server:** the run's source variables are the run's alone, planned with, and no check ([eedacb4](https://github.com/no0dles/hammerkit/commit/eedacb4d4254fc0864a46b5f1f493a6702e7b0fa))
* **server:** write a link in a sandbox as a link when reading its tree ([69baee2](https://github.com/no0dles/hammerkit/commit/69baee2b1d1292f14c5aab81eab435d08d6911b6))
* set no deadline for a timeout longer than a timer can wait ([c23b693](https://github.com/no0dles/hammerkit/commit/c23b6933892a4465247e5bc97c55bacf29988719))
* take a link on a server as the link when hashing sources ([a88f8fc](https://github.com/no0dles/hammerkit/commit/a88f8fc4f981bd0e35a6884d200c85c321c21d39))
* the init of a service of an include needs it by a host name ([f10d288](https://github.com/no0dles/hammerkit/commit/f10d2880258b91490b20b5b00d031bf2e6176a56))
* the output of a dep a service mounts counts by its path, not by its volume's name ([24c8c9d](https://github.com/no0dles/hammerkit/commit/24c8c9dacfdf707638301378ca029f42f04b8b9d))
* the process of a run takes the volume scope of a service run ([2ba7772](https://github.com/no0dles/hammerkit/commit/2ba7772912aa524ed18eeb7914ccac07fa46aed0))
* tighten a few local defaults ([799d6e9](https://github.com/no0dles/hammerkit/commit/799d6e91bf52ef6c9aee73284692ece7e439eea9))
* tighten what runs disclose and what cache keys cover ([9c13c90](https://github.com/no0dles/hammerkit/commit/9c13c90e035a250eb8a3339ca3d65144dd21dd4e))
* trust a service run's task claim, clean old states on restore ([5106b15](https://github.com/no0dles/hammerkit/commit/5106b15e2e0f2f3592789fc454699c67a778959d)), closes [#141](https://github.com/no0dles/hammerkit/issues/141)
* use the runner only for tasks that mount the whole sandbox ([90f4c5f](https://github.com/no0dles/hammerkit/commit/90f4c5f571c285c0b8630d11419f2384acc1766d))
* wait out kind's late network policy in the kubernetes network spec ([85b7043](https://github.com/no0dles/hammerkit/commit/85b704388fb5d4bfc515204abacd807530f694fe))
* where the checkout of a service is does not change its definition ([3b288f7](https://github.com/no0dles/hammerkit/commit/3b288f76e57972ef4bcda8e49f97c04e2878eadf))


### Features

* a service run on Kubernetes moves to another commit in place ([b218a69](https://github.com/no0dles/hammerkit/commit/b218a69cd5e978c803b821a496b8cd5630be2bfc))
* a service that watches its files gets the changed ones on a move, its pod stays ([b9fcbaf](https://github.com/no0dles/hammerkit/commit/b9fcbaf9f171f405160e1e2af264e0448a7a6489))
* agent harness clients for sandboxes (hammerkit mcp, pi, opencode) ([776e62a](https://github.com/no0dles/hammerkit/commit/776e62aa770ab238f03ff45eb9261ae970710a2b))
* aggregate tasks that only bundle their deps ([280c3f3](https://github.com/no0dles/hammerkit/commit/280c3f32d6da75fdb5e7856ae2e92579cc680344))
* arguments and network ceilings for server runs ([07e0d9c](https://github.com/no0dles/hammerkit/commit/07e0d9ca5f46b708806a8eae1755e3be006ab425))
* **build:** build a Dockerfile in a task with build ([#160](https://github.com/no0dles/hammerkit/issues/160)) ([25c912e](https://github.com/no0dles/hammerkit/commit/25c912eea44a734a7a04d0e98414d86b09886827))
* cap every task of a run with --max-timeout ([ac4a6c1](https://github.com/no0dles/hammerkit/commit/ac4a6c193a6567a935a3b72df33fae2083e3811e))
* capAdd for container tasks, granted on a server only in a sandboxed runtime ([21ad578](https://github.com/no0dles/hammerkit/commit/21ad578c7658784431ea53d5821d06e373a044a0))
* cli and agent tools for service runs, tests (wip) ([c72f7d8](https://github.com/no0dles/hammerkit/commit/c72f7d86135c021d24bd8dfbbd74279715935e1e))
* **cli:** default to the only remote and explain secret account errors ([#162](https://github.com/no0dles/hammerkit/issues/162)) ([648468b](https://github.com/no0dles/hammerkit/commit/648468bab74f2f0211ab94494b191ddba9d30074))
* **cli:** remote status and remote services, filters for remote runs ([4e6f8a8](https://github.com/no0dles/hammerkit/commit/4e6f8a882cf29823a6049b38b917ed3b4e686dff))
* close agents' ways out with per-task args and a network ceiling for secret tasks ([29dcf68](https://github.com/no0dles/hammerkit/commit/29dcf6821b509946aff4d85814e71b8b68211c2f))
* **dashboard:** a source filter on the tasks page, as on runs ([fd7b3bb](https://github.com/no0dles/hammerkit/commit/fd7b3bbe215c624969c5e32359eebab390f8b0a6))
* **dashboard:** a timeline of the run, and command and log as tabs of a task ([8342a4f](https://github.com/no0dles/hammerkit/commit/8342a4f7a57df46e17c903d765df16a44df66333))
* **dashboard:** build file page in tabs, services on top of the graph, toggles per build file ([63f61a6](https://github.com/no0dles/hammerkit/commit/63f61a6cba3e694956822acc2e32a5b837b99936))
* **dashboard:** build files, sandboxes and a reworked runs, tasks and run page ([d28d8d2](https://github.com/no0dles/hammerkit/commit/d28d8d27139cedec8a6c2bd7320212636be39a38))
* **dashboard:** call what uses the capacity active resources ([e27cd8f](https://github.com/no0dles/hammerkit/commit/e27cd8f2848b2d5f4d03198c11b6fbb2f4488452))
* **dashboard:** drop the approvals and the capacity's not shown from the overview ([df4e45a](https://github.com/no0dles/hammerkit/commit/df4e45a55c91d09b2c778be36670569e5f6111f8))
* **dashboard:** drop the note under the Services title ([8e62393](https://github.com/no0dles/hammerkit/commit/8e6239396f6477065e810b16af0d3fcd73331654))
* **dashboard:** drop the services section from the overview ([4ce8ec3](https://github.com/no0dles/hammerkit/commit/4ce8ec36e18a7c9e40dcd7f208c2b642be5e6a42))
* **dashboard:** endpoints by the name of their service, the port only where a service has more ([8218f37](https://github.com/no0dles/hammerkit/commit/8218f3769b03f1794e1e178dfc818e84fd5ca79b))
* **dashboard:** filter services by text, state, source and user ([c049c5a](https://github.com/no0dles/hammerkit/commit/c049c5ad3a0ca6d8ba64089761d7ed08f2a4e3dc))
* **dashboard:** hide the queue on the overview while nothing waits ([54b2e53](https://github.com/no0dles/hammerkit/commit/54b2e538a339622ddc9799b3ecbeaf2013337ad5))
* **dashboard:** list Tasks before Runs in the navigation ([a2802f8](https://github.com/no0dles/hammerkit/commit/a2802f8ec56af0835e9700c24ed8859d55d259e7))
* **dashboard:** name service runs by their services, with state and build file ([d939497](https://github.com/no0dles/hammerkit/commit/d9394975c5411686f752ab06edec3620600e79de))
* **dashboard:** names for people, links to the code host, and a stop for who may publish endpoints ([f7bbc5d](https://github.com/no0dles/hammerkit/commit/f7bbc5d9637e617ce0d61e42d2a4e7bb384d8193))
* **dashboard:** only the groups of services that have runs ([b356ad8](https://github.com/no0dles/hammerkit/commit/b356ad898d49608371a1939c8abbfb983864d6cd))
* **dashboard:** say why the capacity's total or use is not known instead of an empty bar ([6493519](https://github.com/no0dles/hammerkit/commit/6493519e3031e348f019384ca681997241f7c5b0))
* **dashboard:** service runs by repository, as on the tasks page ([0e5ed13](https://github.com/no0dles/hammerkit/commit/0e5ed1379b07d2fdcf967af39f6d595ae38ccd90))
* **dashboard:** services with when they started, the end and sleep on hover, and branch and commit as source ([ec69c05](https://github.com/no0dles/hammerkit/commit/ec69c054c82c16470974ee7c5b35f68cac188049))
* **dashboard:** show each task's steps on its own timeline line ([332c83d](https://github.com/no0dles/hammerkit/commit/332c83d538c548dd1109ef8bc06a85fe88b18537))
* **dashboard:** sign out below the name in the header ([1e95d96](https://github.com/no0dles/hammerkit/commit/1e95d96b5bca7d7e1e45257c79bb84c112db2b40))
* **dashboard:** split run timeline into waiting, setup and command time ([ceac6c3](https://github.com/no0dles/hammerkit/commit/ceac6c335c097dd570cce84ef98c81426891b175))
* **dashboard:** the capacity meters as x of the total, their parts on hover ([1c4cce4](https://github.com/no0dles/hammerkit/commit/1c4cce467269b9765e35e5dbed042f1ee9ef42b9))
* **dashboard:** the graph of a run's tasks, with the panel of a task ([6690a3e](https://github.com/no0dles/hammerkit/commit/6690a3e621bfb35146e65575b96c9d3f3ec06767))
* **dashboard:** the hover of a service's start in the order started, sleeps, ends ([9201ee7](https://github.com/no0dles/hammerkit/commit/9201ee79c913d1b5150a4d6e5010c7abab6bb166))
* **dashboard:** the log of each task below it on the run page ([fa8d833](https://github.com/no0dles/hammerkit/commit/fa8d833f0a377b6a752b79db4bb9bf16e9cfcd82))
* **dashboard:** the tasks of a build file as a graph, one opened in a panel ([5346f8f](https://github.com/no0dles/hammerkit/commit/5346f8f2ae38d9c4ca84bed8090226f2c306fcaf))
* **dashboard:** what uses the capacity, by run and sandbox, instead of namespaces ([26a4068](https://github.com/no0dles/hammerkit/commit/26a40680faf3b521bcd764039caf2d03216211bb))
* forward raw TCP to a host and port of an allow list ([1bc68b5](https://github.com/no0dles/hammerkit/commit/1bc68b5bf64521f933982fadf17fa621d7512c11))
* **harness:** opencode 2 plugin, with opencode 1 kept through server ([4e68a36](https://github.com/no0dles/hammerkit/commit/4e68a3668852cf67685d27158f8b9de09fec1ef2))
* **harness:** the agent clients pin the hash of a published version ([6707478](https://github.com/no0dles/hammerkit/commit/670747889032386e14e8e6344fe9dd0883dbfa2c)), closes [#94](https://github.com/no0dles/hammerkit/issues/94)
* **kubernetes:** a service sets how often it may be restarted before it fails ([a62df3a](https://github.com/no0dles/hammerkit/commit/a62df3a1eeb672672ede80a7a5ac5807ca0eb48b))
* **kubernetes:** set the size of the claim of a task or service ([80f8a2f](https://github.com/no0dles/hammerkit/commit/80f8a2f732025c6ca7915e153b9a61c220f4714b))
* let agents check a sandbox and CI verify the result without running it ([d2043fc](https://github.com/no0dles/hammerkit/commit/d2043fc10f91258e2736748c93e79db65b0dc74e))
* network limits for tasks and services ([fc30a62](https://github.com/no0dles/hammerkit/commit/fc30a6288b349bafb22c00cb42f69b186d21f45d))
* one build file for local runs and a server ([4f2c9eb](https://github.com/no0dles/hammerkit/commit/4f2c9eb4d5e648db41ebc2a1e65c557ad7caf69d))
* pass arguments to a task or service after -- ([392916b](https://github.com/no0dles/hammerkit/commit/392916b1d388623a227512395a38a5e5d15857a2))
* push from the agent clients, and token variables for remote commands ([5e04b73](https://github.com/no0dles/hammerkit/commit/5e04b73c6eb32bd0ba478a796f33fab34beec14e))
* record the tasks check runs pass, by the cache key of their files ([5ad0d9d](https://github.com/no0dles/hammerkit/commit/5ad0d9d52c26892f3ce11d0e9d0097bff8e2ad83))
* remote dashboard prints the address of the dashboard; docs of the dashboard ([e879f6c](https://github.com/no0dles/hammerkit/commit/e879f6cd7db5e824f14c17ed7ea3dce01afb70f4))
* remote up moves a service run that is up to another commit ([b6b5468](https://github.com/no0dles/hammerkit/commit/b6b546897313f15e7e767870ae67f74c86fd0206))
* **remote:** a token command per server with remote add --token-command ([4a95878](https://github.com/no0dles/hammerkit/commit/4a95878f3c7765bb6a9a123335f369e1ed2e022b))
* **remote:** activity of all users, approvals, logs, timings and capacity on the dashboard ([4b15ae5](https://github.com/no0dles/hammerkit/commit/4b15ae5a4ba015a96a06025305fb775fc924e444))
* **remote:** make failed runs traceable: causes, Kubernetes service logs, cluster state, remote logs ([8b204e9](https://github.com/no0dles/hammerkit/commit/8b204e9fc691d996ca1e325d20a5992abdd41835))
* **remote:** offer to publish a missing build file on remote up and run ([6a8625e](https://github.com/no0dles/hammerkit/commit/6a8625eb6bfc422b0c2e9df3a7d61bef931a547d))
* **remote:** remote run starts a run of a published build file from a git ref and follows it ([5839c39](https://github.com/no0dles/hammerkit/commit/5839c39fe00a9acd17ae9b303e26e1ca462dd843))
* **remote:** show the runs of others only within the caller's repositories ([0eff329](https://github.com/no0dles/hammerkit/commit/0eff3298361931b48b9467b65d845e6769e26767))
* **remote:** the dashboard as a React app with Tailwind CSS ([6fb5d22](https://github.com/no0dles/hammerkit/commit/6fb5d227ef5e9ee6a500082b305c46c3471dc061))
* retry a run that is over from the dashboard and the CLI ([f729d78](https://github.com/no0dles/hammerkit/commit/f729d78136284892e7efaf8de9f24bbb0b18c892))
* run --no-restore checks cache hits without downloading them ([6581b6a](https://github.com/no0dles/hammerkit/commit/6581b6a479415f2620a990d6c11cd37c2dd93a29))
* run sandbox commands in a warm runner pod on kubernetes ([81e4a01](https://github.com/no0dles/hammerkit/commit/81e4a01199180cd6d7300579f8bd79625b55e8c6))
* run the named tasks of a run together, longest chain first ([bcba5cb](https://github.com/no0dles/hammerkit/commit/bcba5cbadc6d7928b7a8cc5eb71d830bbd943df9))
* run the runs of one caller side by side on Kubernetes ([a54f5bd](https://github.com/no0dles/hammerkit/commit/a54f5bdd0a8805bbf0fd39712c298f4c32818ae3))
* run_task and run_logs in the opencode plugin, and no shell task needed ([f6331c2](https://github.com/no0dles/hammerkit/commit/f6331c21fcb0a224738468aa87aeb7756675d663))
* **server:** a dashboard at hammerkit.<domain> behind the sign-in of endpoints ([2d6f2b7](https://github.com/no0dles/hammerkit/commit/2d6f2b73136213e3f003fb3acb94416bf5550837))
* **server:** a name for a subject whose tokens name nobody ([d4c7495](https://github.com/no0dles/hammerkit/commit/d4c74958689714f40c5c04a6592e818b3973f813))
* **server:** a pull or push type per branch in sandbox grants ([313410f](https://github.com/no0dles/hammerkit/commit/313410f43587d7d36c77f94eed2248fe8e65fb21)), closes [#93](https://github.com/no0dles/hammerkit/issues/93)
* **server:** an overview of the queue, the places and the limits of a caller ([8571db7](https://github.com/no0dles/hammerkit/commit/8571db7fd65e4c54bcccb73b62fd295f16eeda82))
* **server:** annotate published build files with where they come from ([e193aec](https://github.com/no0dles/hammerkit/commit/e193aeca64aec6c9a1809126526cea95fd8c6f4c))
* **server:** grant sandboxes per repository on the entitlement ([5f36f6a](https://github.com/no0dles/hammerkit/commit/5f36f6aab19c634180f880b78f1d35fc4e36eaab)), closes [#93](https://github.com/no0dles/hammerkit/issues/93)
* **server:** keep sandboxes as claims on a Kubernetes backend ([ef2c592](https://github.com/no0dles/hammerkit/commit/ef2c5921b7929156e314efbc3b837e49fb2bbcad))
* **server:** keep the claims of a repository per branch, so runs of two branches go side by side ([d5f1f3e](https://github.com/no0dles/hammerkit/commit/d5f1f3ed1a0ddb1a65753baf272ec6553642206e))
* **server:** keep the claims of tasks between the runs of a source ([2d38c09](https://github.com/no0dles/hammerkit/commit/2d38c09af94338193d9c4c6e39b58da3edfa861b))
* **server:** limit the network of Jobs on a Kubernetes backend ([0af378d](https://github.com/no0dles/hammerkit/commit/0af378d1330b7464c81cdfc890a0936139ebc95a)), closes [#98](https://github.com/no0dles/hammerkit/issues/98)
* **server:** mint GitHub App tokens with hammerkit github-app-token ([fef914d](https://github.com/no0dles/hammerkit/commit/fef914d97120b0b8fd380f8998d959b83dd35402))
* **server:** name published build files by their hash only ([187f138](https://github.com/no0dles/hammerkit/commit/187f13861990cf310cec2551afb0e29ee4e6649d))
* **server:** name the build file of each task in a version's plan ([c088ca8](https://github.com/no0dles/hammerkit/commit/c088ca86d6264a8dd386f4e30ab6d5b17b597c7d))
* **server:** per-task run results, wait and log reads ([61300a6](https://github.com/no0dles/hammerkit/commit/61300a6f8872e481a1eb50ad9040172d5b26a851))
* **server:** push sandboxes with the source's secret ([b374826](https://github.com/no0dles/hammerkit/commit/b374826d1f3e215cba981f4f8e1d1036670b6b94))
* **server:** push the changes of a sandbox to an allowed branch ([c52b016](https://github.com/no0dles/hammerkit/commit/c52b01652eb77b821db3e9a7e20273d1d2126600))
* **server:** push to the branches an entitlement types push, with the source's pushSecret ([0a8911b](https://github.com/no0dles/hammerkit/commit/0a8911ba8e6aabd2a58bc536e219a74424cb26dd))
* **server:** read, search and edit the files of a sandbox ([1484173](https://github.com/no0dles/hammerkit/commit/14841730446e842cb3f5cb1b8e1dad6980b014c9))
* **server:** run tasks as Jobs on a Kubernetes backend ([dabb1e1](https://github.com/no0dles/hammerkit/commit/dabb1e1d54e46ad799f54af1435ee79d13921a75))
* **server:** runs hand their tasks the repository, ref and commit they are from ([328d317](https://github.com/no0dles/hammerkit/commit/328d317c28b6ae6c5c614fc1519ba7835ea5748b))
* **server:** sandboxes on a host ([21080a8](https://github.com/no0dles/hammerkit/commit/21080a8e354bb67c5ee30c1e3c1bfbcd47d06734))
* **server:** the phases of a run before its tasks, on its timeline ([9c3bd14](https://github.com/no0dles/hammerkit/commit/9c3bd14ed4469271b146e99df4e69cc73eaa4267))
* **server:** who observes sees the published build files ([616f981](https://github.com/no0dles/hammerkit/commit/616f98161eaaf70fc5390f464b68688c3bb6605e))
* service runs keep the volumes of their services while they sleep ([5244bec](https://github.com/no0dles/hammerkit/commit/5244bec5f50b8144e320dec2b31124a4e8ae816c))
* service runs sleep without requests and wake on a visit; first review round ([21ac262](https://github.com/no0dles/hammerkit/commit/21ac2629e07c58e6fb56d1c467a4cdfe8ec51284)), closes [#118](https://github.com/no0dles/hammerkit/issues/118)
* service runs with endpoints behind the server's sign-in (wip) ([adbd63c](https://github.com/no0dles/hammerkit/commit/adbd63cbc8c9a0d27d3a5e28f68c08e3c1c438f3))
* skip the cache for a run with arguments ([0f92c77](https://github.com/no0dles/hammerkit/commit/0f92c77c81626bed4a349beb2e06568d2d5ca1fe))
* the pods of a service run go where the pods that mount the same claims run ([2a229fb](https://github.com/no0dles/hammerkit/commit/2a229fb9a9f96c7bbe56f1b8f431b10ae90617e4))
* up and down by name, inputs for local includes ([aa0e7fe](https://github.com/no0dles/hammerkit/commit/aa0e7fe2dbe486bcc20a300ccd40bc18af3752e8))


### Performance Improvements

* **cache:** compute the keys of an execution once, and hash a file once ([3d6ab0c](https://github.com/no0dles/hammerkit/commit/3d6ab0cd3e242bd75b4898eee913c28f8a55e461))
* don't hash the sources of a task whose cache is off ([118af0b](https://github.com/no0dles/hammerkit/commit/118af0bb203450aadc177f868f2b6eae9523251b))
* keep a sandbox's files pod while its runs work on a cluster ([6d7fab7](https://github.com/no0dles/hammerkit/commit/6d7fab700fe6f888559c57ea457b441a435b6d9c))
* **server:** keep a task's egress proxy on a sandbox for its next runs ([f4dafa7](https://github.com/no0dles/hammerkit/commit/f4dafa7cad455e7cbfa86ee9abfc0553cc9adf9c))
* **server:** walk a sandbox in parallel, and once per run ([715e758](https://github.com/no0dles/hammerkit/commit/715e758429252ab2d053a20013635618450bb344))
* **server:** walk a sandbox once per run, and answer before measuring it ([3811101](https://github.com/no0dles/hammerkit/commit/3811101f7b51bfe25d7788f15fccebcaedf7cd91))


### BREAKING CHANGES

* `continuous` is no longer allowed on tasks. Make such a task
a service with `continuous: true`, with its `cmds` as its `cmd`.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01V5Mva5VXXXJYjvn6sMiS6q
* `continuous` is for services only. A task with `continuous` is refused;
move it to a container service with `continuous: true` (its `cmds` become one `cmd`).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01LfriuDVjXt1yHW1mHstejS
* `continuous` is no longer allowed on tasks. Make such a task
a service with `continuous: true`, with its `cmds` as its `cmd`.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01LfriuDVjXt1yHW1mHstejS

# [1.26.0](https://github.com/no0dles/hammerkit/compare/v1.25.0...v1.26.0) (2026-10-14)


### Features

* pass arguments to a task or service after -- ([#95](https://github.com/no0dles/hammerkit/issues/95)) ([52745e5](https://github.com/no0dles/hammerkit/commit/52745e5c4b3b88ebb9a320d6aa92b188c70600bf))

# [1.25.0](https://github.com/no0dles/hammerkit/compare/v1.24.0...v1.25.0) (2026-10-11)


### Features

* **server:** redesign remote compute around accounts, repositories and isolated runs ([#90](https://github.com/no0dles/hammerkit/issues/90)) ([8ddc5ae](https://github.com/no0dles/hammerkit/commit/8ddc5ae557a18c88c2d49e3ee6a003bd19f319c5))

# [1.24.0](https://github.com/no0dles/hammerkit/compare/v1.23.0...v1.24.0) (2026-10-11)


### Features

* remote compute server with OAuth, published build files and approvals ([#84](https://github.com/no0dles/hammerkit/issues/84)) ([8e6b382](https://github.com/no0dles/hammerkit/commit/8e6b38212499f634e48fe251cf8c534c6bfcd19a))

# [1.23.0](https://github.com/no0dles/hammerkit/compare/v1.22.0...v1.23.0) (2026-10-11)


### Features

* secret providers read as service accounts, per-run secret masking ([#85](https://github.com/no0dles/hammerkit/issues/85)) ([bd61b9d](https://github.com/no0dles/hammerkit/commit/bd61b9de48cec1b8f3c19c23d52059591c80c89a))

# [1.22.0](https://github.com/no0dles/hammerkit/compare/v1.21.2...v1.22.0) (2026-10-11)


### Features

* add tsc, eslint, prettier, jest and helm to the catalog and remove best-practices ([#88](https://github.com/no0dles/hammerkit/issues/88)) ([88661dd](https://github.com/no0dles/hammerkit/commit/88661dd8c8f735433c3da0e14b21349b7fcd2092))

## [1.21.2](https://github.com/no0dles/hammerkit/compare/v1.21.1...v1.21.2) (2026-10-11)


### Bug Fixes

* restore transitive dependencies when a dependent task re-runs ([#79](https://github.com/no0dles/hammerkit/issues/79)) ([3932a8b](https://github.com/no0dles/hammerkit/commit/3932a8b8d56d53db9bb0f9258df42894ab2f8d61))

## [1.21.1](https://github.com/no0dles/hammerkit/compare/v1.21.0...v1.21.1) (2026-10-11)


### Bug Fixes

* let fetch set content-length for registry blob uploads ([#77](https://github.com/no0dles/hammerkit/issues/77)) ([98c66f7](https://github.com/no0dles/hammerkit/commit/98c66f7f42647ebaf09517ade9f24ce2a9f11f02))

# [1.21.0](https://github.com/no0dles/hammerkit/compare/v1.20.0...v1.21.0) (2026-10-11)


### Features

* add docker to the catalog ([#75](https://github.com/no0dles/hammerkit/issues/75)) ([1a642d8](https://github.com/no0dles/hammerkit/commit/1a642d87e0bc3e3d2b66c347d0f1d0154f11ae2d))

# [1.20.0](https://github.com/no0dles/hammerkit/compare/v1.19.1...v1.20.0) (2026-10-11)


### Features

* add dotnet to the catalog ([#73](https://github.com/no0dles/hammerkit/issues/73)) ([0fe2132](https://github.com/no0dles/hammerkit/commit/0fe2132b2da441b4733459b2b5eb5f42b562a139))

## [1.19.1](https://github.com/no0dles/hammerkit/compare/v1.19.0...v1.19.1) (2026-10-11)


### Bug Fixes

* mount the go and cargo caches from the home directory ([#72](https://github.com/no0dles/hammerkit/issues/72)) ([37b060c](https://github.com/no0dles/hammerkit/commit/37b060c782966b33cb888f95d4de0a01a523d910))

# [1.19.0](https://github.com/no0dles/hammerkit/compare/v1.18.0...v1.19.0) (2026-10-10)


### Features

* add pip, go and cargo to the catalog ([#68](https://github.com/no0dles/hammerkit/issues/68)) ([f0c466a](https://github.com/no0dles/hammerkit/commit/f0c466ae394806772c13ec1abb2085fbb4fa6717))

# [1.18.0](https://github.com/no0dles/hammerkit/compare/v1.17.0...v1.18.0) (2026-10-10)


### Features

* explain --definition shows a task's resolved definition and where it came from ([#65](https://github.com/no0dles/hammerkit/issues/65)) ([55ab065](https://github.com/no0dles/hammerkit/commit/55ab06582ce802133e469b55e7bb71a740b87869))

# [1.17.0](https://github.com/no0dles/hammerkit/compare/v1.16.0...v1.17.0) (2026-10-10)


### Features

* includes pull refreshes remote includes, clean --cache purges them ([#64](https://github.com/no0dles/hammerkit/issues/64)) ([a76ae0e](https://github.com/no0dles/hammerkit/commit/a76ae0e694e7bd7fe92a51db39f91d22d7adb9af))

# [1.16.0](https://github.com/no0dles/hammerkit/compare/v1.15.0...v1.16.0) (2026-10-10)


### Features

* add a catalog of tested tasks with npm, yarn and pnpm install ([#63](https://github.com/no0dles/hammerkit/issues/63)) ([62992f8](https://github.com/no0dles/hammerkit/commit/62992f8328aa239130ed03ed46a713a5dc380c9f))

# [1.15.0](https://github.com/no0dles/hammerkit/compare/v1.14.1...v1.15.0) (2026-10-10)


### Features

* extend carries the base file's envs and can reset inherited values ([#62](https://github.com/no0dles/hammerkit/issues/62)) ([e02216e](https://github.com/no0dles/hammerkit/commit/e02216eb3419fabcb9e9a7778638c49ede4f3643))

## [1.14.1](https://github.com/no0dles/hammerkit/compare/v1.14.0...v1.14.1) (2026-10-10)


### Bug Fixes

* a task extending a chain of tasks inherits every base once ([#61](https://github.com/no0dles/hammerkit/issues/61)) ([33b5567](https://github.com/no0dles/hammerkit/commit/33b5567caafda74c9d594cb98f141ba5b217f598))

# [1.14.0](https://github.com/no0dles/hammerkit/compare/v1.13.1...v1.14.0) (2026-10-10)


### Features

* include build files from a git repository, with inputs ([#60](https://github.com/no0dles/hammerkit/issues/60)) ([1eaf6bd](https://github.com/no0dles/hammerkit/commit/1eaf6bd3449dbc4cb36a7e1f901d5f0811de3d4b)), closes [#26](https://github.com/no0dles/hammerkit/issues/26)

## [1.13.1](https://github.com/no0dles/hammerkit/compare/v1.13.0...v1.13.1) (2026-10-10)


### Bug Fixes

* clean without a Docker daemon ([#57](https://github.com/no0dles/hammerkit/issues/57)) ([6fd2be4](https://github.com/no0dles/hammerkit/commit/6fd2be4c12a5fb1993d538723e68bf4106d8b88f))

# [1.13.0](https://github.com/no0dles/hammerkit/compare/v1.12.0...v1.13.0) (2026-10-10)


### Features

* **cli:** explain --check exits 1 when a task would be a cache miss ([#56](https://github.com/no0dles/hammerkit/issues/56)) ([e137189](https://github.com/no0dles/hammerkit/commit/e137189a13ec4f707d827f06300e6b2f4e5ab5db))

# [1.12.0](https://github.com/no0dles/hammerkit/compare/v1.11.3...v1.12.0) (2026-10-10)


### Features

* container resource requests and limits ([#53](https://github.com/no0dles/hammerkit/issues/53)) ([05bf33d](https://github.com/no0dles/hammerkit/commit/05bf33decc008e222eb1767738045e82b05e9798)), closes [#18](https://github.com/no0dles/hammerkit/issues/18)
