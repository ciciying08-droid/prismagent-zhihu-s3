# 自托管部署演练用的“服务器”：Alibaba Cloud Linux 4（x86_64，glibc 2.38）+ systemd + sshd。
# 模拟 zly 的 ECS：登录用户 admin、免密 sudo、Node 22.22.0 装在 admin 的家目录（与 nvm 安装方式相同的路径形态）。
# 注意：workerd 需要 glibc >= 2.35，AlmaLinux 9（2.34）无法运行。
FROM alibaba-cloud-linux-4-registry.cn-hangzhou.cr.aliyuncs.com/alinux4/alinux4:latest
ARG NODE_VERSION=22.22.0
ARG NODE_MIRROR=https://registry.npmmirror.com/-/binary/node
# 镜像默认指向 ECS 内网源，容器外不可达，换成公网源。
RUN sed -i 's#mirrors.cloud.aliyuncs.com#mirrors.aliyun.com#g' /etc/yum.repos.d/*.repo \
 && dnf -y install systemd openssh-server sudo curl tar gzip xz procps-ng shadow-utils findutils diffutils which && dnf clean all
RUN useradd -m admin && echo 'admin ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/admin && chmod 440 /etc/sudoers.d/admin \
 && install -d -m 700 -o admin -g admin /home/admin/.ssh
RUN mkdir -p /home/admin/.nvm/versions/node \
 && curl -fsSL "$NODE_MIRROR/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C /home/admin/.nvm/versions/node \
 && mv /home/admin/.nvm/versions/node/node-v$NODE_VERSION-linux-x64 /home/admin/.nvm/versions/node/v$NODE_VERSION \
 && chown -R admin:admin /home/admin/.nvm \
 && echo "export PATH=/home/admin/.nvm/versions/node/v$NODE_VERSION/bin:\$PATH" >> /home/admin/.bashrc \
 && echo "export PATH=/home/admin/.nvm/versions/node/v$NODE_VERSION/bin:\$PATH" > /etc/profile.d/zz-admin-node.sh
RUN ssh-keygen -A && sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config \
 && systemctl enable sshd && systemctl mask systemd-logind.service getty.target console-getty.service
# 在 Apple Silicon 上经 Rosetta 跑 x86_64 时，Rosetta 的翻译需要可写可执行内存，systemd 自带服务的
# MemoryDenyWriteExecute/SystemCallFilter 会让 journald 等崩溃。只在演练镜像里放开；真机 x86 不受影响。
RUN for unit in systemd-journald systemd-userdbd systemd-oomd; do mkdir -p /etc/systemd/system/$unit.service.d; \
      printf '[Service]\nMemoryDenyWriteExecute=no\nSystemCallFilter=\nSystemCallArchitectures=\n' > /etc/systemd/system/$unit.service.d/rosetta.conf; done \
 && mkdir -p /etc/systemd/system/sshd.service.d && printf '[Unit]\nAfter=\nAfter=network.target\n' > /etc/systemd/system/sshd.service.d/boot.conf
COPY authorized_keys /home/admin/.ssh/authorized_keys
RUN chown admin:admin /home/admin/.ssh/authorized_keys && chmod 600 /home/admin/.ssh/authorized_keys
STOPSIGNAL SIGRTMIN+3
CMD ["/usr/sbin/init"]
