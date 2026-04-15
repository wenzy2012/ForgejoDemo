function requireRole(role) {
  return (req, res, next) => {
    const userId = req.header("x-user-id");
    const userRole = req.header("x-user-role");

    if (!userId || !userRole) {
      return res.status(401).json({
        error: "缺少身份信息，请设置 x-user-id 和 x-user-role 请求头",
      });
    }

    if (userRole !== role) {
      return res.status(403).json({
        error: `当前接口仅允许角色 ${role} 访问`,
      });
    }

    req.user = { id: userId, role: userRole };
    next();
  };
}

function requireAnyRole(roles) {
  return (req, res, next) => {
    const userId = req.header("x-user-id");
    const userRole = req.header("x-user-role");
    if (!userId || !userRole) {
      return res.status(401).json({
        error: "缺少身份信息，请设置 x-user-id 和 x-user-role 请求头",
      });
    }
    if (!roles.includes(userRole)) {
      return res.status(403).json({
        error: `当前接口仅允许角色 ${roles.join("/")} 访问`,
      });
    }
    req.user = { id: userId, role: userRole };
    next();
  };
}

module.exports = {
  requireRole,
  requireAnyRole,
};
